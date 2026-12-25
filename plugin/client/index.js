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
      var entry = {
        startSeq: startSeq,
        endSeq: endSeq,
        markerSeq: isFiniteNumber(item.markerSeq) ? item.markerSeq : undefined,
      }
      if (Array.isArray(item.seqs)) entry.seqs = item.seqs.filter(isFiniteNumber)
      out.push(entry)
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
      if (Array.isArray(range.seqs) && range.seqs.indexOf(seq) !== -1) return true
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
  function turnOfViewNode(node) {
    if (!node || !node.location || typeof node.location !== 'object') return undefined
    var loc = node.location
    if (loc.kind === 'step' && loc.turn && typeof loc.turn === 'object' && isFiniteNumber(loc.turn.turn)) return loc.turn.turn
    if (loc.kind === 'turn' && loc.turn && typeof loc.turn === 'object' && isFiniteNumber(loc.turn.turn)) return loc.turn.turn
    if (isFiniteNumber(loc.turn)) return loc.turn
    return undefined
  }

  function computeHiddenNodeKeys(nodes, ranges) {
    if (!Array.isArray(nodes) || !Array.isArray(ranges) || ranges.length === 0) return []
    var keys = []
    var seen = Object.create(null)
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i]
      if (!node || typeof node.key !== 'string') continue
      // 部分过程卡（失败提示、回合尾部）没有 anchorSeq，只能靠回合号兜底，
      // 不能因为缺 anchorSeq 就直接跳过，否则回退后它们会残留在界面上。
      var hasAnchor = isFiniteNumber(node.anchorSeq)
      var hit = hasAnchor && isSeqHidden(ranges, node.anchorSeq)
      if (!hit) {
        var nodeTurn = turnOfViewNode(node)
        if (nodeTurn !== undefined) {
          for (var r = 0; r < ranges.length; r++) {
            var range = ranges[r]
            if (!isFiniteNumber(range.turn)) continue
            if (range.turn !== nodeTurn) continue
            // 我们自己的分隔条 marker 不因回合匹配而被隐藏
            if (hasAnchor && node.anchorSeq === range.markerSeq) continue
            // 「回退到此」保留选中的消息，只移除其后的内容；同轮里 seq 早于移除起点的节点必须留下
            // （本区间抬高的 endSeq 已把它们排除在外，回合兜底不能反过来吞掉它们）。
            if (hasAnchor && node.anchorSeq < range.startSeq) continue
            hit = true
            break
          }
        }
      }
      if (!hit) continue
      if (seen[node.key] === true) continue
      seen[node.key] = true
      keys.push(node.key)
    }
    return keys
  }

  /**
   * 挑出「整轮节点都已被隐藏」的轮号。
   *
   * DSH 把一个 step run 的工具过程包在 ChatGroupSeat 里（宿主
   * dsh-client-ui-chat/src/client/chat/ChatGroupSeat.tsx:195-196）：容器根只有
   * data-chat-group-key / data-chat-anchor-key / data-chat-turn，没有 data-chat-node-key，
   * 组头文案（ProcessGroupHeader）来自宿主分组状态。所以成员行全 display:none 后，
   * 「执行了命令，已读取图片」这类旧汇总仍留在流里；整轮被移除时必须按轮号连容器一起隐藏。
   *
   * 判定口径：该轮解析得出的每个节点都已不可见。部分隐藏（如「回退到此」保留同轮
   * 选中消息）的轮次不能收进来，否则按轮号隐藏会连累保留的消息。
   * 我们自己的回退/重试分隔条（MARKER_KIND）被设计成保持可见，不参与判定。
   *
   * 「已不可见」有两种来源：节点 key 在 hiddenKeys 里；或者节点用合成 anchorSeq
   * （宿主 CHAT_SYNTHETIC_SEQ_OFFSETS 的负偏移，如 turn-process 控制行的
   * controlAnchorSeq - 0.1）落在隐藏区间起点之前不足 1 个 seq 的位置——这类行跟着所属
   * 事件走，事件被隐藏时行也不会出现。
   *
   * @param {ReadonlyArray<object>} nodes - useChat 快照节点。
   * @param {ReadonlyArray<string>} hiddenKeys - computeHiddenNodeKeys 的结果。
   * @param {ReadonlyArray<object>} [ranges] - 生效后的隐藏区间（computeEffectiveUiRanges 的结果）。
   * @returns {Set<number>} 整轮隐藏的轮号集合（无命中返回空集合）。
   */
  function computeFullyHiddenTurns(nodes, hiddenKeys, ranges) {
    var turns = new Set()
    if (!Array.isArray(nodes) || nodes.length === 0) return turns
    var hidden = Object.create(null)
    if (Array.isArray(hiddenKeys)) {
      for (var k = 0; k < hiddenKeys.length; k++) hidden[hiddenKeys[k]] = true
    }
    var starts = []
    if (Array.isArray(ranges)) {
      for (var r = 0; r < ranges.length; r++) {
        if (ranges[r] && isFiniteNumber(ranges[r].startSeq)) starts.push(ranges[r].startSeq)
      }
    }
    function nodeHidden(node) {
      if (hidden[node.key] === true) return true
      if (starts.length === 0 || !isFiniteNumber(node.anchorSeq)) return false
      for (var s = 0; s < starts.length; s++) {
        if (node.anchorSeq < starts[s] && starts[s] - node.anchorSeq < 1) return true
      }
      return false
    }
    // every[turn]：该轮每个节点都已被隐藏（出现任一未隐藏节点即置 false）
    var every = Object.create(null)
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i]
      if (!node || typeof node.key !== 'string') continue
      if (node.kind === MARKER_KIND) continue
      var nodeTurn = turnOfViewNode(node)
      if (!isFiniteNumber(nodeTurn)) continue
      if (nodeHidden(node)) {
        if (every[nodeTurn] === undefined) every[nodeTurn] = true
      } else {
        every[nodeTurn] = false
      }
    }
    for (var turn in every) {
      if (every[turn] === true) turns.add(Number(turn))
    }
    return turns
  }

  function markerNodeText(node) {
    if (!node || typeof node !== 'object') return ''
    var d = node.data && typeof node.data === 'object' ? node.data : null
    // 生产形状：buildMarkerState 把文案放进 data.text，buildViewNode 原样挂到节点上（不 reshape），
    // 分隔条渲染器读的也是它。其余形状只作兼容旧快照/测试夹具的兜底。
    if (d && typeof d.text === 'string' && d.text !== '') return d.text
    var blocks = (d && Array.isArray(d.content) && d.content)
      || (d && d.message && Array.isArray(d.message.content) && d.message.content)
      || (Array.isArray(node.content) ? node.content : null)
    if (Array.isArray(blocks)) return blocks.map(function (b) { return (b && b.text) || '' }).join(' ')
    if (typeof node.text === 'string') return node.text
    return ''
  }

  /**
   * 为「删除整轮」标记补充所属回合号与完整日志区间（覆盖 turn/start 到 turn/end 之间所有卡片），
   * 纯客户端渲染层计算，HMR 立即生效，不依赖 sessionProjections apply 换代缓存。
   */
  function computeEffectiveUiRanges(nodes, ranges) {
    if (!Array.isArray(ranges)) return []
    var list = Array.isArray(nodes) ? nodes.filter(function (n) { return n && isFiniteNumber(n.anchorSeq) }) : []
    return ranges.map(function (range) {
      var base = { startSeq: range.startSeq, endSeq: range.endSeq, markerSeq: range.markerSeq }
      if (Array.isArray(range.seqs)) base.seqs = range.seqs
      if (!isFiniteNumber(range.markerSeq)) return base
      var markerNode = null
      var anchorNode = null
      for (var i = 0; i < list.length; i++) {
        if (list[i].anchorSeq === range.markerSeq) markerNode = list[i]
        if (list[i].anchorSeq === range.startSeq) anchorNode = list[i]
      }
      if (!markerNode) return base
      var txt = markerNodeText(markerNode)
      // 删除整轮 / 删除单条 / 回退 / 重试 四种标记都发生在「标记之前的内容不再属于上下文」的位置上：
      // 抬到 markerSeq - 1 是历史会话（日志里没有 hide-range 记录）的兜底，
      // 否则只靠 projection 的精确区间会漏掉挂在 turn/attempt seq 上的报错卡与过程卡。
      var extendsBackstop = txt.indexOf('此处的一轮对话') === 0
        || txt.indexOf('此前的对话已在此处回退') === 0
        || txt.indexOf('本轮已重试') === 0
      if (!extendsBackstop) return base
      base.endSeq = Math.max(base.endSeq, range.markerSeq - 1)
      var turnNum = turnOfViewNode(anchorNode)
      if (turnNum === undefined) {
        for (var j = 0; j < list.length; j++) {
          if (list[j].anchorSeq >= range.startSeq && list[j].anchorSeq <= range.endSeq) {
            var t = turnOfViewNode(list[j])
            if (t !== undefined) { turnNum = t; break }
          }
        }
      }
      if (turnNum !== undefined) base.turn = turnNum
      return base
    })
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

  /**
   * 生成隐藏旧行的样式表文本；空列表返回空串。
   * 第二个参数是 computeFullyHiddenTurns 的结果（可选，保持向后兼容）：
   * 每个整轮隐藏的轮号追加一条 ChatGroupSeat 容器规则，把工具过程分组头一起收起。
   */
  function buildHideCss(keys, fullyHiddenTurns) {
    var parts = []
    if (Array.isArray(keys)) {
      for (var i = 0; i < keys.length; i++) {
        if (typeof keys[i] !== 'string' || keys[i] === '') continue
        parts.push('[data-chat-node-key="' + escapeCssAttributeValue(keys[i]) + '"]{display:none !important;}')
      }
    }
    var turns = []
    if (fullyHiddenTurns instanceof Set) {
      fullyHiddenTurns.forEach(function (turn) { turns.push(turn) })
    } else if (Array.isArray(fullyHiddenTurns)) {
      turns = fullyHiddenTurns
    }
    turns = turns.filter(function (turn) { return isFiniteNumber(turn) })
    turns.sort(function (left, right) { return left - right })
    for (var t = 0; t < turns.length; t++) {
      parts.push('[data-chat-group-key][data-chat-turn="' + escapeCssAttributeValue(turns[t]) + '"]{display:none !important;}')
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
    descriptor('retryTurn', [SESSION_ID_PARAM, SEQ_PARAM], 'RewindResult', parseRewindResult),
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

  // --- 设置页「对话整理」纯逻辑（Node 可测，无 DOM 依赖）。---
  var DAY_MS = 86400000
  var TIDY_POLICY_KEYS = Object.freeze([
    'archiveAfterDays', 'deleteAfterDays', 'trashRetentionDays', 'checkIntervalMinutes', 'autoArchive', 'autoDelete',
  ])
  var TIDY_FIELD_META = Object.freeze({
    archiveAfterDays: { label: '归档阈值', unit: '天', min: 1, max: 3650, summary: function (v) { return '闲置 ' + v + ' 天归档' } },
    deleteAfterDays: { label: '回收站阈值', unit: '天', min: 1, max: 3650, summary: function (v) { return '闲置 ' + v + ' 天入站' } },
    trashRetentionDays: { label: '回收站保留', unit: '天', min: 1, max: 3650, summary: function (v) { return '保留 ' + v + ' 天' } },
    checkIntervalMinutes: { label: '检查间隔', unit: '分钟', min: 1, max: 1440, summary: function (v) { return '每 ' + v + ' 分钟巡检' } },
    autoArchive: { label: '自动归档', bool: true, summary: function (v) { return v ? '自动归档开' : '自动归档关' } },
    autoDelete: { label: '自动入站清理', bool: true, summary: function (v) { return v ? '自动入站/清站开' : '自动入站/清站关' } },
  })

  var TIDY_PRESETS = Object.freeze([
    Object.freeze({
      id: 'balanced',
      label: '均衡省心',
      tagline: '自动归档 · 手动清站',
      badge: '推荐',
      policy: Object.freeze({ archiveAfterDays: 30, deleteAfterDays: 30, trashRetentionDays: 7, checkIntervalMinutes: 60, autoArchive: true, autoDelete: false }),
    }),
    Object.freeze({
      id: 'auto',
      label: '全自动托管',
      tagline: '归档清站全自动',
      badge: '',
      policy: Object.freeze({ archiveAfterDays: 14, deleteAfterDays: 45, trashRetentionDays: 7, checkIntervalMinutes: 30, autoArchive: true, autoDelete: true }),
    }),
    Object.freeze({
      id: 'manual',
      label: '全手动掌控',
      tagline: '绝不自动处理',
      badge: '',
      policy: Object.freeze({ archiveAfterDays: 60, deleteAfterDays: 60, trashRetentionDays: 14, checkIntervalMinutes: 120, autoArchive: false, autoDelete: false }),
    }),
  ])

  var PRESERVE_TEMPLATES = Object.freeze([
    Object.freeze({
      id: 'acceptance',
      label: '验收与关键数字',
      content: '- 必须逐字保留用户明确提出的验收标准、阈值数字与关键约束。\n- 必须保留所有配置键名、端口号、命令与文件绝对路径。\n',
    }),
    Object.freeze({
      id: 'git',
      label: '分支与未提交状态',
      content: '- 必须保留当前 git 分支名、未提交/未跟踪文件清单与最近一次测试结果。\n- 必须保留当前正在修改的文件路径与未解决的报错原文。\n',
    }),
    Object.freeze({
      id: 'rules',
      label: '项目规则与禁令',
      content: '- 必须逐字保留 AGENTS.md / 项目规则中的工程约束与禁止事项（如不自动 commit）。\n- 必须保留用户说过的“不要 / 禁止 / 千万别”类指令原文。\n',
    }),
  ])

  /** 生成「让 Agent 帮我写」跳转新对话时预填的准备语（不发送）。 */
  function buildPreserveAgentPrompt(preservePath) {
    var target = typeof preservePath === 'string' && preservePath.trim() !== '' ? preservePath.trim() : '~/.dsh/kt-rewind/compaction-preserve.md'
    return [
      '这是 KT Rewind 插件的「必须保留的内容」规则文档，用来规定对话压缩时必须保留的内容。',
      '',
      '目标文件：' + target,
      '这个文件保存后，每次压缩都会把它的内容逐字追加到交接指南末尾。',
      '请直接用文件写入工具写入上面的路径（如果 KT Rewind 的 preserveDocSet 能力/工具可用，也可以调用它）；不要只把规则贴在聊天里。',
      '',
      '要求：',
      '- 先读取该文件现有内容，保留已有规则，不要删除无关内容；',
      '- 把要保留的规则按「每行一条」整理后写入；',
      '- 写入后回读确认，再告诉用户具体改了哪些内容。',
      '',
      '我想加入的规则：',
      '',
    ].join('\n')
  }

  /** 预设选项显示：主名 + 副 id（不重复拼接、不把“当前”塞进名字）。 */
  function presetOptionParts(entry) {
    var e = entry || {}
    var id = String(e.id || '')
    var name = typeof e.name === 'string' && e.name.trim() !== '' ? e.name.trim() : id
    return { label: name, sub: name !== id ? id : '' }
  }

  /** 模型选项显示：主名为模型名，副信息为 provider（用于触发器右侧展示来源）。 */
  function modelOptionParts(entry, groupId) {
    var e = entry || {}
    var id = String(e.id || '')
    var name = typeof e.name === 'string' && e.name.trim() !== '' ? e.name.trim() : id
    var prefix = groupId ? String(groupId) + '/' : ''
    var label = prefix && name.indexOf(prefix) === 0 ? name.slice(prefix.length) : name
    var sub = name !== id ? id : ''
    if (sub === label) sub = ''
    return { label: label, sub: sub }
  }

  /** 初始/切换模型时的推理等级：优先当前合法值，其次模型默认，最后取列表中间档，保证必有明确选中项。 */
  function pickInitialEffort(efforts, currentEffort, defaultEffort) {
    var list = Array.isArray(efforts) ? efforts.filter(function (e) { return e && e.id }) : []
    if (list.length === 0) return ''
    var ids = list.map(function (e) { return e.id })
    if (currentEffort && ids.indexOf(currentEffort) !== -1) return currentEffort
    if (defaultEffort && ids.indexOf(defaultEffort) !== -1) return defaultEffort
    return list[Math.floor(list.length / 2)].id
  }

  /** 推理等级选项显示：只保留一个干净的等级名。 */
  function effortLabelText(entry) {
    var e = entry || {}
    return String((typeof e.name === 'string' && e.name !== '' ? e.name : e.id) || '')
  }

  function tabSwitchDirection(fromKey, toKey, order) {
    var list = Array.isArray(order) ? order : []
    var from = list.indexOf(fromKey)
    var to = list.indexOf(toKey)
    if (from < 0 || to < 0 || from === to) return 1
    return to > from ? 1 : -1
  }

  function matchTidyPreset(policy) {
    if (!policy || typeof policy !== 'object') return 'custom'
    for (var i = 0; i < TIDY_PRESETS.length; i++) {
      var p = TIDY_PRESETS[i].policy
      var same = true
      for (var j = 0; j < TIDY_POLICY_KEYS.length; j++) {
        var k = TIDY_POLICY_KEYS[j]
        if (policy[k] !== p[k]) { same = false; break }
      }
      if (same) return TIDY_PRESETS[i].id
    }
    return 'custom'
  }

  function isSamePolicy(a, b) {
    if (!a || !b) return false
    for (var i = 0; i < TIDY_POLICY_KEYS.length; i++) {
      var k = TIDY_POLICY_KEYS[i]
      if (a[k] !== b[k]) return false
    }
    return true
  }

  function validateTidyPolicyDraft(rawValues) {
    var values = rawValues && typeof rawValues === 'object' ? rawValues : {}
    var errors = {}
    var policy = {}
    for (var i = 0; i < TIDY_POLICY_KEYS.length; i++) {
      var key = TIDY_POLICY_KEYS[i]
      var meta = TIDY_FIELD_META[key]
      var raw = values[key]
      if (meta.bool) {
        if (typeof raw !== 'boolean') {
          errors[key] = '开关值无效'
        } else {
          policy[key] = raw
        }
        continue
      }
      var text = typeof raw === 'string' ? raw.trim() : (raw === undefined || raw === null ? '' : String(raw))
      if (text === '' || !/^\d+$/.test(text)) {
        errors[key] = '请输入 ' + meta.min + '–' + meta.max + ' 的整数'
        continue
      }
      var n = Number(text)
      if (!Number.isInteger(n) || n < meta.min || n > meta.max) {
        errors[key] = '范围是 ' + meta.min + '–' + meta.max + ' ' + meta.unit
        continue
      }
      policy[key] = n
    }
    return { ok: Object.keys(errors).length === 0, errors: errors, policy: policy }
  }

  function parseCompactThreshold(raw) {
    var text = typeof raw === 'string' ? raw.trim() : (raw === undefined || raw === null ? '' : String(raw))
    if (text === '' || text === '0') return { ok: true, percent: 0 }
    if (!/^\d+$/.test(text)) return { ok: false, error: '请输入 0–99 的整数（0 或留空 = 跟随原生）' }
    var n = Number(text)
    if (!Number.isInteger(n) || n < 0 || n > 99) return { ok: false, error: '请输入 0–99 的整数（0 或留空 = 跟随原生）' }
    return { ok: true, percent: n }
  }

  function compactThresholdMeta(percent) {
    var p = Number(percent)
    if (!isFiniteNumber(p) || p <= 0) {
      return {
        percent: 0,
        isNative: true,
        sliderValue: 80,
        badge: '原生',
        tone: 'neutral',
        headline: '跟随宿主原生触发时机',
        detail: '由 DSH 默认策略决定何时自动压缩；手动 /compact 随时可用。',
      }
    }
    var clamped = Math.max(1, Math.min(99, Math.round(p)))
    var sliderValue = Math.max(20, Math.min(95, clamped))
    if (clamped < 40) {
      return {
        percent: clamped, isNative: false, sliderValue: sliderValue, badge: '激进省流', tone: 'warn',
        headline: '上下文用到 ' + clamped + '% 即压缩',
        detail: '最省空间、长任务更轻快；原文更早折叠，细节可用 kt_recall 取回。',
      }
    }
    if (clamped <= 60) {
      return {
        percent: clamped, isNative: false, sliderValue: sliderValue, badge: '均衡区间', tone: 'good',
        headline: '上下文用到 ' + clamped + '% 时压缩',
        detail: '空间余量与上下文完整度较均衡，适合大多数日常开发会话。',
      }
    }
    return {
      percent: clamped, isNative: false, sliderValue: sliderValue, badge: '晚压保真', tone: 'neutral',
      headline: '上下文用到 ' + clamped + '% 才压缩',
      detail: '尽量保留更多原文上下文，但单次压缩前占用的上下文更长。',
    }
  }

  function describeTidyEffect(policy) {
    var p = policy || {}
    var a = p.archiveAfterDays
    var d = p.deleteAfterDays
    var t = p.trashRetentionDays
    if (p.autoArchive && p.autoDelete) {
      return '未归档且闲置满 ' + a + ' 天自动归档；已归档且闲置满 ' + d + ' 天自动移入回收站；回收站满 ' + t + ' 天自动物理删除（不可恢复）。'
    }
    if (p.autoArchive && !p.autoDelete) {
      return '未归档且闲置满 ' + a + ' 天自动归档（随时可取消归档）；移入回收站与彻底清理由你手动确认。'
    }
    if (!p.autoArchive && p.autoDelete) {
      return '已归档且闲置满 ' + d + ' 天的对话自动移入回收站，回收站满 ' + t + ' 天后自动物理清理；未归档对话不自动归档。'
    }
    return '插件不会自动归档、移入回收站或清理任何对话，全部由你在本页手动执行。'
  }

  function diffPolicyFields(patch, base) {
    var out = []
    var p = patch && typeof patch === 'object' ? patch : {}
    var b = base && typeof base === 'object' ? base : {}
    for (var i = 0; i < TIDY_POLICY_KEYS.length; i++) {
      var key = TIDY_POLICY_KEYS[i]
      if (!Object.prototype.hasOwnProperty.call(p, key) || p[key] === undefined) continue
      if (p[key] === b[key]) continue
      var meta = TIDY_FIELD_META[key]
      out.push({ key: key, label: meta.label, text: meta.summary(p[key]) })
    }
    return out
  }

  function effectivePolicyFor(state, workspaceId) {
    var s = state && typeof state === 'object' ? state : {}
    var out = Object.assign({}, s.global || {})
    var patch = workspaceId !== undefined && s.workspaces ? s.workspaces[workspaceId] : undefined
    if (patch && typeof patch === 'object') {
      Object.keys(patch).forEach(function (key) {
        if (Object.prototype.hasOwnProperty.call(TIDY_FIELD_META, key)) out[key] = patch[key]
      })
    }
    return out
  }

  function trashDaysLeft(item, state, now) {
    var entry = item || {}
    var policy = effectivePolicyFor(state, entry.workspaceId)
    var retention = Number(policy.trashRetentionDays)
    if (!isFiniteNumber(retention) || retention <= 0) retention = 7
    var at = Number(entry.trashedAt)
    var refNow = isFiniteNumber(now) ? now : Date.now()
    if (!isFiniteNumber(at) || at <= 0) return { expired: entry.expired === true, daysLeft: retention }
    var remainingMs = at + retention * DAY_MS - refNow
    return {
      expired: entry.expired === true || remainingMs <= 0,
      daysLeft: remainingMs <= 0 ? 0 : Math.max(1, Math.ceil(remainingMs / DAY_MS)),
    }
  }

  function formatRelativeTimeText(ms, now) {
    if (!isFiniteNumber(ms) || ms <= 0) return '—'
    var refNow = isFiniteNumber(now) ? now : Date.now()
    var diff = Math.max(0, refNow - ms)
    if (diff < 45000) return '刚刚'
    if (diff < 3600000) return Math.max(1, Math.floor(diff / 60000)) + ' 分钟前'
    if (diff < DAY_MS) return Math.max(1, Math.floor(diff / 3600000)) + ' 小时前'
    if (diff < 30 * DAY_MS) return Math.max(1, Math.floor(diff / DAY_MS)) + ' 天前'
    return formatFullTimeText(ms).slice(0, 10)
  }

  function formatFullTimeText(ms) {
    if (!isFiniteNumber(ms) || ms <= 0) return '—'
    try {
      return new Intl.DateTimeFormat('zh-CN', {
        year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
      }).format(new Date(ms))
    } catch {
      return formatTimeText(ms)
    }
  }

  function sessionDisplayTitle(item, titles) {
    var entry = item || {}
    if (typeof entry.title === 'string' && entry.title.trim() !== '') return entry.title
    var id = String(entry.sessionId || '')
    if (titles && typeof titles[id] === 'string' && titles[id].trim() !== '') return titles[id]
    return id ? '对话 · ' + shortIdText(id) : '未命名对话'
  }

  /**
   * 合并两批标题映射：incoming 按 id 覆盖 current，空值/非字符串不覆盖已有标题。
   * 纯函数：不修改入参，非法入参按空对象兜底。
   */
  function mergeTitles(currentTitles, incomingTitles) {
    var current = currentTitles && typeof currentTitles === 'object' && !Array.isArray(currentTitles) ? currentTitles : {}
    var incoming = incomingTitles && typeof incomingTitles === 'object' && !Array.isArray(incomingTitles) ? incomingTitles : {}
    var out = {}
    Object.keys(current).forEach(function (id) { out[id] = current[id] })
    Object.keys(incoming).forEach(function (id) {
      var value = incoming[id]
      if (typeof value === 'string' && value !== '') out[id] = value
    })
    return out
  }

  /** 把标题请求列表按固定大小切片（默认 100），纯函数不改入参。 */
  function chunkTitleRequests(list, size) {
    var source = Array.isArray(list) ? list : []
    var limit = isFiniteNumber(size) && size >= 1 ? Math.floor(size) : 100
    var chunks = []
    for (var i = 0; i < source.length; i += limit) {
      chunks.push(source.slice(i, i + limit))
    }
    return chunks
  }

  function truncateMiddleText(text, maxChars) {
    var s = String(text || '')
    var limit = isFiniteNumber(maxChars) && maxChars > 8 ? maxChars : 36
    if (s.length <= limit) return s
    return s.slice(0, limit - 1) + '…'
  }

  function describeAuditEntry(entry, titles, now) {
    var e = entry && typeof entry === 'object' ? entry : {}
    var count = isFiniteNumber(e.count) ? e.count : (Array.isArray(e.items) ? e.items.length : 1)
    var action = String(e.action || '')
    var map = {
      policy: { verb: '更新了整理策略', tone: 'info', icon: 'sliders' },
      archive: { verb: '归档了 ' + count + ' 个对话', tone: 'accent', icon: 'archive' },
      'archive-batch': { verb: '批量归档了 ' + count + ' 个对话', tone: 'accent', icon: 'archive' },
      unarchive: { verb: '取消归档了 ' + count + ' 个对话', tone: 'info', icon: 'undo' },
      trash: { verb: '将 ' + count + ' 个对话移入回收站', tone: 'warn', icon: 'trash' },
      'trash-batch': { verb: '将 ' + count + ' 个对话移入回收站', tone: 'warn', icon: 'trash' },
      restore: { verb: '从回收站恢复了 ' + count + ' 个对话', tone: 'good', icon: 'undo' },
      purge: { verb: '永久清理了 ' + count + ' 个回收站条目', tone: 'danger', icon: 'trash' },
    }
    var spec = map[action] || { verb: action || '执行了一次整理操作', tone: 'neutral', icon: 'clock' }
    var preview = ''
    if (Array.isArray(e.items) && e.items.length > 0) {
      var first = e.items[0] || {}
      var firstTitle = (typeof first.title === 'string' && first.title.trim() !== '')
        ? first.title
        : (titles && first.sessionId && titles[first.sessionId] ? titles[first.sessionId] : '')
      if (firstTitle) preview = truncateMiddleText(firstTitle, 28) + (e.items.length > 1 || count > 1 ? ' 等' : '')
    }
    if (!preview && action === 'policy' && isFiniteNumber(e.workspaceOverrides)) {
      preview = e.workspaceOverrides > 0 ? '含 ' + e.workspaceOverrides + ' 个工作区独立规则' : '全局默认策略'
    }
    if (!preview && isFiniteNumber(e.bytes) && e.bytes > 0) preview = formatBytesText(e.bytes)
    return {
      title: spec.verb,
      preview: preview,
      tone: spec.tone,
      icon: spec.icon,
      actorLabel: e.actor === 'auto' ? '自动巡检' : e.actor === 'command' ? '命令' : '',
      timeText: formatRelativeTimeText(e.at, now),
      fullTime: formatFullTimeText(e.at),
    }
  }

  /** token 估算值格式化：51900 → '51.9K'，950 → '950'。 */
  function formatTokenCount(value) {
    var n = Number(value)
    if (!isFinite(n) || n < 0) return '0'
    n = Math.round(n)
    if (n < 1000) return String(n)
    if (n < 1000000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'K'
    return (n / 1000000).toFixed(1).replace(/\.0$/, '') + 'M'
  }

  function contextGuardMinTools(data) {
    if (data == null || data.minTools == null || data.minTools === '') return 10
    var m = Number(data.minTools)
    return isFinite(m) && m >= 0 ? m : 10
  }

  function contextGuardDismissed(dismissedMap, serverName) {
    if (!dismissedMap) return false
    if (typeof dismissedMap.has === 'function') return dismissedMap.has(serverName)
    if (Array.isArray(dismissedMap)) return dismissedMap.indexOf(serverName) !== -1
    return dismissedMap[serverName] === true
  }

  /** 挑出当前对话需要展示询问/确认横幅的 server 列表（纯函数）。仅 confirm 项，已确认的 auto 不再返回。 */
  function contextGuardBannerItems(data, dismissedMap) {
    if (!data || typeof data !== 'object' || data.enabled !== true || data.askOnSession !== true) return []
    if (!Array.isArray(data.servers)) return []
    var minTools = contextGuardMinTools(data)
    var out = []
    for (var i = 0; i < data.servers.length; i++) {
      var s = data.servers[i]
      if (!s || typeof s !== 'object' || typeof s.serverName !== 'string' || !s.serverName) continue
      if (contextGuardDismissed(dismissedMap, s.serverName)) continue
      var tc = Number(s.toolCount)
      var qualifies = isFinite(tc) && tc >= minTools
      if (s.mode === 'ask') {
        if (s.canManage !== false && qualifies) out.push(s)
      } else if (s.mode === 'auto' && !s.acknowledged && qualifies) {
        out.push(s)
      }
    }
    return out
  }

  /** 挑出当前对话需要展示按需挂载状态条（loading/connected/error）的已确认 auto server（纯函数）。只受总开关控制。 */
  function contextGuardStatusItems(data, dismissedMap) {
    if (!data || typeof data !== 'object' || data.enabled !== true) return []
    if (!Array.isArray(data.servers)) return []
    var out = []
    for (var i = 0; i < data.servers.length; i++) {
      var s = data.servers[i]
      if (!s || typeof s !== 'object' || typeof s.serverName !== 'string' || !s.serverName) continue
      if (s.mode !== 'auto' || s.acknowledged !== true) continue
      if (s.mountedStatus === 'loading') {
        if (!contextGuardDismissed(dismissedMap, s.serverName + ':loading')) out.push(s)
      } else if (s.mountedStatus === 'connected' && s.activeForSession !== false) {
        if (!contextGuardDismissed(dismissedMap, s.serverName + ':connected')) out.push(s)
      } else if (s.mountedStatus === 'error') {
        if (!contextGuardDismissed(dismissedMap, s.serverName + ':error')) out.push(s)
      }
    }
    return out
  }

  /** 状态条按钮集合（纯函数）：connected/loading 可关闭，error 可重试/忽略。 */
  function contextGuardStatusActions(status) {
    if (status === 'connected') return ['unload', 'dismiss']
    if (status === 'loading') return ['dismiss']
    if (status === 'error') return ['retry', 'dismiss']
    return []
  }

  /** 恢复全局挂载但当前进程 loader 无法热启用时的重启提示（纯函数）。 */
  function contextGuardRestartNotice(data, dismissedMap) {
    if (!data || typeof data !== 'object' || data.enabled !== true) return ''
    if (contextGuardDismissed(dismissedMap, '__restartRequired__')) return ''
    var needed = data.restartRequired === true
      || (Array.isArray(data.servers) && data.servers.some(function (s) { return s && s.restartRequired === true }))
    return needed ? '已恢复全局挂载，重启 DSH 后生效' : ''
  }

  /** 参与「已挂载成功」5 秒自动隐藏的 serverName 指纹串（排序去重，轮询刷新不重置计时）。 */
  function contextGuardConnectedAutoHideKey(statusItems, dismissedMap) {
    if (!Array.isArray(statusItems)) return ''
    var seen = Object.create(null)
    var names = []
    for (var i = 0; i < statusItems.length; i++) {
      var s = statusItems[i]
      if (!s || s.mountedStatus !== 'connected' || typeof s.serverName !== 'string') continue
      if (seen[s.serverName] || contextGuardDismissed(dismissedMap, s.serverName + ':connected')) continue
      seen[s.serverName] = true
      names.push(s.serverName)
    }
    names.sort()
    return names.join(',')
  }

  /** 关闭某条状态提示（纯函数），key 为 `${serverName}:${status}`。 */
  function contextGuardDismissStatus(dismissedMap, serverName, status) {
    var next = Object.assign({}, dismissedMap || {})
    next[serverName + ':' + status] = true
    return next
  }

  /** 清理已失效的状态条关闭记录：server 当前状态不再是该状态时删除对应 key（纯函数）。 */
  function contextGuardPruneDismissed(dismissedMap, servers) {
    if (!dismissedMap || typeof dismissedMap !== 'object' || !Array.isArray(servers)) return dismissedMap
    var next = null
    var statuses = ['loading', 'connected', 'error']
    for (var i = 0; i < servers.length; i++) {
      var s = servers[i]
      if (!s || !s.serverName) continue
      for (var j = 0; j < statuses.length; j++) {
        var k = s.serverName + ':' + statuses[j]
        var active = s.mountedStatus === statuses[j] && !(statuses[j] === 'connected' && s.activeForSession === false)
        if (dismissedMap[k] && !active) {
          if (!next) next = Object.assign({}, dismissedMap)
          delete next[k]
        }
      }
    }
    return next || dismissedMap
  }

  /** 设置页 context 页签徽标：待确认（ask 或未 acknowledged）的 server 数。 */
  function contextGuardPendingCount(data) {
    if (!data || !Array.isArray(data.servers)) return 0
    var count = 0
    for (var i = 0; i < data.servers.length; i++) {
      var s = data.servers[i]
      if (s && typeof s === 'object' && (s.mode === 'ask' || !s.acknowledged)) count++
    }
    return count
  }

  /** 触发词输入（逗号/中文逗号/换行分隔）→ 去重小写非空数组。 */
  function parseContextGuardTriggers(text) {
    var parts = String(text == null ? '' : text).split(/[,，\n]/u)
    var out = []
    for (var i = 0; i < parts.length; i++) {
      var kw = parts[i].trim().toLowerCase()
      if (kw && out.indexOf(kw) === -1) out.push(kw)
    }
    return out
  }

  /** 请求序号闸门：只有最新一次请求的 token 有效（切会话 / 新请求后旧响应自动作废）。 */
  function createRequestGate() {
    var seq = 0
    return {
      next: function () { seq += 1; return seq },
      current: function () { return seq },
      isCurrent: function (token) { return token === seq },
      invalidate: function () { seq += 1 },
    }
  }

  /** 响应是否属于当前会话且是最新请求（纯函数）。 */
  function contextGuardResponseCurrent(token, gate, responseSessionId, currentSessionId) {
    if (!gate || typeof gate.isCurrent !== 'function' || !gate.isCurrent(token)) return false
    return String(responseSessionId) === String(currentSessionId)
  }

  var CONTEXT_GUARD_CLOSED_PREFIX = 'kt-rewind:cg-dismissed:'
  var CONTEXT_GUARD_CLOSED_LEGACY_PREFIX = 'kt-rewind:cg-connected:'

  function contextGuardClosedStorageKey(sessionId) {
    return CONTEXT_GUARD_CLOSED_PREFIX + String(sessionId == null ? '' : sessionId)
  }

  function resolveContextGuardStorage(storage) {
    if (storage) return storage
    try {
      if (typeof localStorage !== 'undefined' && localStorage) return localStorage
    } catch {}
    return null
  }

  /** 读取某会话已关闭的状态条记录，key 为 `${serverName}:${status}`。损坏 JSON / 不可用存储回退空对象。 */
  function readContextGuardClosed(sessionId, storage) {
    var store = resolveContextGuardStorage(storage)
    if (!store) return {}
    var out = {}
    try {
      var raw = store.getItem(contextGuardClosedStorageKey(sessionId))
      if (raw == null) raw = store.getItem(CONTEXT_GUARD_CLOSED_LEGACY_PREFIX + String(sessionId == null ? '' : sessionId))
      var parsed = raw ? JSON.parse(raw) : null
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return out
      for (var key in parsed) {
        if (parsed[key] !== true || typeof key !== 'string' || !key) continue
        out[key.indexOf(':') > 0 ? key : key + ':connected'] = true
      }
    } catch {}
    return out
  }

  /** 写入某会话已关闭的状态条记录；空记录移除 key；setItem 抛错（如 quota）返回 false。 */
  function writeContextGuardClosed(sessionId, dismissedMap, storage) {
    var store = resolveContextGuardStorage(storage)
    if (!store) return false
    try {
      var out = {}
      var map = dismissedMap && typeof dismissedMap === 'object' ? dismissedMap : {}
      for (var key in map) {
        if (map[key] === true && typeof key === 'string' && key.indexOf(':') > 0) out[key] = true
      }
      var storeKey = contextGuardClosedStorageKey(sessionId)
      if (Object.keys(out).length === 0) store.removeItem(storeKey)
      else store.setItem(storeKey, JSON.stringify(out))
      try { store.removeItem(CONTEXT_GUARD_CLOSED_LEGACY_PREFIX + String(sessionId == null ? '' : sessionId)) } catch {}
      return true
    } catch {
      return false
    }
  }

  /** 删除某会话的关闭记录（会话永久清理后调用）。 */
  function removeContextGuardClosed(sessionId, storage) {
    var store = resolveContextGuardStorage(storage)
    if (!store) return false
    try {
      store.removeItem(contextGuardClosedStorageKey(sessionId))
      store.removeItem(CONTEXT_GUARD_CLOSED_LEGACY_PREFIX + String(sessionId == null ? '' : sessionId))
      return true
    } catch {
      return false
    }
  }

  /** 清理不在 activeSessionIds 中的孤儿关闭记录，返回被删除的 storage key 列表。 */
  function pruneContextGuardClosedStorage(activeSessionIds, storage) {
    var store = resolveContextGuardStorage(storage)
    if (!store) return []
    var keep = {}
    if (activeSessionIds && typeof activeSessionIds.forEach === 'function') {
      activeSessionIds.forEach(function (id) { keep[String(id)] = true })
    }
    var removed = []
    try {
      var keys = []
      for (var i = 0; i < store.length; i++) {
        var key = store.key(i)
        if (typeof key !== 'string') continue
        if (key.indexOf(CONTEXT_GUARD_CLOSED_PREFIX) === 0 || key.indexOf(CONTEXT_GUARD_CLOSED_LEGACY_PREFIX) === 0) keys.push(key)
      }
      for (var j = 0; j < keys.length; j++) {
        var prefix = keys[j].indexOf(CONTEXT_GUARD_CLOSED_PREFIX) === 0 ? CONTEXT_GUARD_CLOSED_PREFIX : CONTEXT_GUARD_CLOSED_LEGACY_PREFIX
        var sid = keys[j].slice(prefix.length)
        if (!keep[sid]) {
          store.removeItem(keys[j])
          removed.push(keys[j])
        }
      }
    } catch {}
    return removed
  }

  /** 批量操作结果摘要：全失败或部分失败给错误文案并列出失败数；0 成功且 0 总数返回 null；成功才给 ok 文案。 */
  function summarizeBatchOutcome(kind, total, okCount, errors) {
    var n = isFiniteNumber(total) ? total : 0
    var ok = isFiniteNumber(okCount) ? okCount : 0
    var errs = Array.isArray(errors) ? errors.filter(function (e) { return typeof e === 'string' && e }) : []
    var fail = Math.max(n - ok, errs.length)
    if (fail > 0) {
      var label = kind === 'restore' ? '恢复' : kind === 'unarchive' ? '找回' : '清理'
      var msg = label + '失败 ' + fail + ' 个'
      if (ok > 0) msg += '（成功 ' + ok + ' 个）'
      if (errs.length > 0) msg += '：' + errs[0]
      return { ok: false, okCount: ok, failCount: fail, message: msg }
    }
    if (ok > 0) {
      var success = kind === 'restore'
        ? '已从回收站恢复 ' + ok + ' 个对话'
        : kind === 'unarchive'
          ? '已撤销归档，找回 ' + ok + ' 个对话'
          : kind === 'purgeExpired'
            ? '已永久清理 ' + ok + ' 个到期条目'
            : '已永久清理 ' + ok + ' 个回收站条目'
      return { ok: true, okCount: ok, failCount: 0, message: success }
    }
    return null
  }

  var HANDOFF_MAX_IMAGES = 6
  var HANDOFF_IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']

  /** 归一化图片 MIME；不支持返回 null。 */
  function normalizeHandoffImageType(type) {
    if (typeof type !== 'string') return null
    var t = type.trim().toLowerCase()
    if (t === 'image/jpg') t = 'image/jpeg'
    return HANDOFF_IMAGE_MEDIA_TYPES.indexOf(t) !== -1 ? t : null
  }

  /** 校验交接图片列表并清洗 name/base64，估算体积不超过单张 12MB、总计 30MB。 */
  function validateHandoffImageList(list) {
    if (!Array.isArray(list)) return { ok: true, images: [] }
    if (list.length > HANDOFF_MAX_IMAGES) return { ok: false, error: '最多只能添加 ' + HANDOFF_MAX_IMAGES + ' 张图片' }
    var images = []
    var totalBytes = 0
    for (var i = 0; i < list.length; i += 1) {
      var item = list[i]
      var label = item && typeof item.name === 'string' && item.name.trim() !== '' ? item.name.trim() : ('第 ' + (i + 1) + ' 张')
      if (!item || typeof item !== 'object') return { ok: false, error: '图片「' + label + '」数据无效' }
      var mediaType = normalizeHandoffImageType(item.mediaType)
      if (!mediaType) return { ok: false, error: '图片「' + label + '」格式不支持，仅支持 PNG、JPEG、WebP 或 GIF' }
      var data = typeof item.data === 'string' ? item.data.replace(/\s+/g, '') : ''
      if (!data || !/^[A-Za-z0-9+/]+={0,2}$/.test(data) || data.length % 4 !== 0) {
        return { ok: false, error: '图片「' + label + '」的 base64 数据无效' }
      }
      var bytes = Math.floor(data.length * 0.75)
      if (bytes > 12 * 1024 * 1024) return { ok: false, error: '图片「' + label + '」超过 12MB，请先压缩' }
      totalBytes += bytes
      if (totalBytes > 30 * 1024 * 1024) return { ok: false, error: '图片总大小超过 30MB，请减少图片数量或压缩图片' }
      var rawName = typeof item.name === 'string' ? item.name : ''
      var keptChars = []
      for (var ci = 0; ci < rawName.length; ci++) {
        var code = rawName.charCodeAt(ci)
        if (code > 31 && (code < 127 || code > 159)) keptChars.push(rawName[ci])
      }
      var name = keptChars.join('').trim().slice(0, 80)
      images.push({ name: name || ('image-' + (i + 1)), mediaType: mediaType, data: data })
    }
    return { ok: true, images: images }
  }

  /** 按内容指纹合并图片，超过上限时保留前 maxCount 张并给出提示。 */
  function mergeHandoffImages(current, additions, maxCount) {
    var limit = maxCount || HANDOFF_MAX_IMAGES
    var merged = Array.isArray(current) ? current.slice() : []
    var adds = Array.isArray(additions) ? additions : []
    var seen = {}
    for (var i = 0; i < merged.length; i += 1) {
      var d = merged[i] && typeof merged[i].data === 'string' ? merged[i].data : ''
      seen[d.length + ':' + d.slice(0, 80)] = true
    }
    for (var j = 0; j < adds.length; j += 1) {
      var item = adds[j]
      if (!item || typeof item.data !== 'string' || !item.data) continue
      var key = item.data.length + ':' + item.data.slice(0, 80)
      if (seen[key]) continue
      seen[key] = true
      merged.push(item)
    }
    if (merged.length > limit) {
      return { images: merged.slice(0, limit), error: '最多只能添加 ' + limit + ' 张图片' }
    }
    return { images: merged }
  }

  function toolStatusPillInfo(data) {
    if (!data || typeof data !== 'object') {
      return { label: '工具现状', dotKind: 'idle', title: '查看当前对话可用的工具与 MCP 状态' }
    }
    const active = typeof data.mcpActiveCount === 'number' ? data.mcpActiveCount : 0
    const errors = typeof data.mcpErrorCount === 'number' ? data.mcpErrorCount : 0
    if (errors > 0) return { label: active > 0 ? '工具现状 ' + active : '工具现状', dotKind: 'error', title: '有 MCP 挂载异常，点击查看详情' }
    if (active > 0) return { label: '工具现状 ' + active, dotKind: 'active', title: '当前对话可用 ' + active + ' 个 MCP，点击查看或收回' }
    return { label: '工具现状', dotKind: 'idle', title: '当前对话未挂载 MCP，点击查看工具现状' }
  }

  /**
   * 胶囊是否该出现在输入框下方的 dock 行。
   * 正常态（MCP 全可用、没有待处理的挂载动作）不占位：这一行归 DSH 的上下文环形表，
   * 胶囊常驻会把 ContextMeter 挤掉、还会改变 composer 高度。只有异常和需要用户收尾的
   * 状态（挂载失败 / 挂载中 / 本会话收回 MCP 或禁用工具）才显示，保留恢复入口。
   */
  function toolStatusPillVisible(data) {
    if (!data || typeof data !== 'object') return false
    if (typeof data.mcpErrorCount === 'number' && data.mcpErrorCount > 0) return true
    const servers = Array.isArray(data.servers) ? data.servers : []
    for (const row of servers) {
      if (!row || typeof row !== 'object') continue
      if (row.mountError) return true
      if (row.mountedStatus === 'mounting' || row.mountedStatus === 'loading' || row.mountedStatus === 'error') return true
      if (row.sessionDenied === true) return true
    }
    const tools = Array.isArray(data.tools) ? data.tools : []
    for (const tool of tools) {
      if (tool && tool.enabled === false) return true
    }
    return false
  }

  function toolServerStatusText(row) {
    const r = row || {}
    if (r.mountedStatus === 'mounting' || r.mountedStatus === 'loading') return { text: '挂载中', tone: 'warn' }
    if (r.mountedStatus === 'error') return { text: '挂载失败', tone: 'danger' }
    if (r.sessionDenied) return { text: '本会话已收回', tone: 'muted' }
    if (r.activeForSession) return { text: '本会话可用', tone: 'ok' }
    return { text: r.mode === 'auto' ? '未挂载' : '未启用', tone: 'muted' }
  }

  function filterToolList(list, query) {
    const arr = Array.isArray(list) ? list : []
    const q = String(query || '').trim().toLowerCase()
    if (!q) return arr
    return arr.filter(t => t && (String(t.name || '').toLowerCase().includes(q) || String(t.description || '').toLowerCase().includes(q)))
  }

  function computeOverlayStackBottom(anchorTop, siblingRects, viewportHeight) {
    const base = Math.max(8, viewportHeight - (anchorTop - 8))
    let bottom = base
    const list = Array.isArray(siblingRects) ? siblingRects : []
    for (const r of list) {
      if (!r || !(r.height >= 4) || !(r.width >= 4)) continue
      if (r.top <= anchorTop + 4 && r.bottom >= anchorTop - 360) {
        bottom = Math.max(bottom, viewportHeight - (r.top - 8))
      }
    }
    return Math.round(bottom)
  }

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
    computeFullyHiddenTurns: computeFullyHiddenTurns,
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
    TIDY_POLICY_KEYS: TIDY_POLICY_KEYS,
    TIDY_FIELD_META: TIDY_FIELD_META,
    TIDY_PRESETS: TIDY_PRESETS,
    PRESERVE_TEMPLATES: PRESERVE_TEMPLATES,
    buildPreserveAgentPrompt: buildPreserveAgentPrompt,
    presetOptionParts: presetOptionParts,
    modelOptionParts: modelOptionParts,
    effortLabelText: effortLabelText,
    pickInitialEffort: pickInitialEffort,
    tabSwitchDirection: tabSwitchDirection,
    matchTidyPreset: matchTidyPreset,
    isSamePolicy: isSamePolicy,
    validateTidyPolicyDraft: validateTidyPolicyDraft,
    parseCompactThreshold: parseCompactThreshold,
    compactThresholdMeta: compactThresholdMeta,
    describeTidyEffect: describeTidyEffect,
    diffPolicyFields: diffPolicyFields,
    effectivePolicyFor: effectivePolicyFor,
    trashDaysLeft: trashDaysLeft,
    formatRelativeTimeText: formatRelativeTimeText,
    formatFullTimeText: formatFullTimeText,
    sessionDisplayTitle: sessionDisplayTitle,
    mergeTitles: mergeTitles,
    chunkTitleRequests: chunkTitleRequests,
    describeAuditEntry: describeAuditEntry,
    formatTokenCount: formatTokenCount,
    filterToolList: filterToolList,
    computeEffectiveUiRanges: computeEffectiveUiRanges,
    computeOverlayStackBottom: computeOverlayStackBottom,
    toolStatusPillInfo: toolStatusPillInfo,
    toolStatusPillVisible: toolStatusPillVisible,
    toolServerStatusText: toolServerStatusText,
    contextGuardBannerItems: contextGuardBannerItems,
    contextGuardStatusItems: contextGuardStatusItems,
    contextGuardConnectedAutoHideKey: contextGuardConnectedAutoHideKey,
    contextGuardStatusActions: contextGuardStatusActions,
    contextGuardRestartNotice: contextGuardRestartNotice,
    contextGuardDismissStatus: contextGuardDismissStatus,
    contextGuardPruneDismissed: contextGuardPruneDismissed,
    contextGuardPendingCount: contextGuardPendingCount,
    parseContextGuardTriggers: parseContextGuardTriggers,
    contextGuardMinTools: contextGuardMinTools,
    createRequestGate: createRequestGate,
    contextGuardResponseCurrent: contextGuardResponseCurrent,
    contextGuardClosedStorageKey: contextGuardClosedStorageKey,
    readContextGuardClosed: readContextGuardClosed,
    writeContextGuardClosed: writeContextGuardClosed,
    removeContextGuardClosed: removeContextGuardClosed,
    pruneContextGuardClosedStorage: pruneContextGuardClosedStorage,
    summarizeBatchOutcome: summarizeBatchOutcome,
    HANDOFF_MAX_IMAGES: HANDOFF_MAX_IMAGES,
    HANDOFF_IMAGE_MEDIA_TYPES: HANDOFF_IMAGE_MEDIA_TYPES,
    normalizeHandoffImageType: normalizeHandoffImageType,
    validateHandoffImageList: validateHandoffImageList,
    mergeHandoffImages: mergeHandoffImages,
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
      var useLayoutEffect = react.useLayoutEffect || useEffect
      var useMemo = react.useMemo
      var useRef = react.useRef
      var useSyncExternalStore = react.useSyncExternalStore
      var createPortal = ReactDOM && typeof ReactDOM.createPortal === 'function' ? ReactDOM.createPortal : null
      var uiPrimitives = null
      try { uiPrimitives = require('@deepseek-ai/dsh-client-ui-primitives/client') } catch { uiPrimitives = null }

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
        '.kt-rewind-action { appearance: none; border: none; background: transparent; color: var(--dsw-alias-label-tertiary, #adb2b8); display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; padding: 6px; border-radius: 8px; box-sizing: border-box; cursor: pointer; transition: background-color 120ms ease, color 120ms ease; }',
        '.kt-rewind-action:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.12)); color: var(--dsw-alias-label-primary, #222); }',
        '.kt-rewind-action:focus-visible:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.12)); color: var(--dsw-alias-label-primary, #222); outline: 2px solid var(--dsw-alias-state-business-primary, #3b6fd8); outline-offset: 2px; }',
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
        ':root {',
        '  --kt-r-bg-canvas: #FFFCF0;',
        '  --kt-r-bg-card: #F2F0E5;',
        '  --kt-r-bg-well: #FFFCF0;',
        '  --kt-r-bg-raised: #FFFCF0;',
        '  --kt-r-bg-hover: #E6E4D9;',
        '  --kt-r-border: #E6E4D9;',
        '  --kt-r-border-strong: #DAD8CE;',
        '  --kt-r-text: #100F0F;',
        '  --kt-r-text-strong: #100F0F;',
        '  --kt-r-text-muted: #6F6E69;',
        '  --kt-r-text-dim: #6F6E69;',
        '  --kt-r-accent: #BC5215;',
        '  --kt-r-accent-hover: #9D4310;',
        '  --kt-r-accent-text: #9D4310;',
        '  --kt-r-accent-contrast: #FFFCF0;',
        '  --kt-r-accent-soft: rgba(188, 82, 21, 0.09);',
        '  --kt-r-accent-soft-2: #FFE7CE;',
        '  --kt-r-accent-border: rgba(188, 82, 21, 0.38);',
        '  --kt-r-success: #5E780A;',
        '  --kt-r-success-bg: rgba(102, 128, 11, 0.11);',
        '  --kt-r-danger: #AF3029;',
        '  --kt-r-danger-bg: rgba(175, 48, 41, 0.08);',
        '  --kt-r-danger-border: rgba(175, 48, 41, 0.28);',
        '  --kt-r-danger-solid: #AF3029;',
        '  --kt-r-danger-solid-hover: #942822;',
        '  --kt-r-on-danger: #FFFCF0;',
        '  --kt-r-warn: #8A6801;',
        '  --kt-r-warn-bg: rgba(173, 131, 1, 0.12);',
        '  --kt-r-warn-border: rgba(173, 131, 1, 0.28);',
        '  --kt-r-info: #205EA6;',
        '  --kt-r-info-bg: rgba(32, 94, 166, 0.09);',
        '  --kt-r-cyan: #24837B;',
        '  --kt-r-cyan-bg: rgba(36, 131, 123, 0.11);',
        '  --kt-r-card-shadow: 0 1px 2px rgba(16, 15, 15, 0.03);',
        '  --kt-r-pop-shadow: 0 18px 50px rgba(16, 15, 15, 0.18), 0 4px 12px rgba(16, 15, 15, 0.08);',
        '  --kt-r-switch-thumb-off: #FFFFFF;',
        '  --kt-r-ease-out: cubic-bezier(0.23, 1, 0.32, 1);',
        '  --kt-r-ease-drawer: cubic-bezier(0.32, 0.72, 0, 1);',
        '  --kt-r-spring: cubic-bezier(0.34, 1.5, 0.64, 1);',
        '  --kt-r-tab-ind-bg: linear-gradient(135deg, #FFE7CE, #FED3AF);',
        '  --kt-r-tab-ind-border: rgba(188, 82, 21, 0.5);',
        '  --kt-r-tab-ind-shadow: 0 4px 14px -4px rgba(188, 82, 21, 0.28);',
        '}',
        'body[data-ds-dark-theme] {',
        '  --kt-r-bg-canvas: #100F0F;',
        '  --kt-r-bg-card: #1C1B1A;',
        '  --kt-r-bg-well: #141312;',
        '  --kt-r-bg-raised: #282726;',
        '  --kt-r-bg-hover: #343331;',
        '  --kt-r-border: rgba(206, 205, 195, 0.09);',
        '  --kt-r-border-strong: #343331;',
        '  --kt-r-text: #CECDC3;',
        '  --kt-r-text-strong: #F2F0E5;',
        '  --kt-r-text-muted: #9F9D96;',
        '  --kt-r-text-dim: #878580;',
        '  --kt-r-accent: #DA702C;',
        '  --kt-r-accent-hover: #EC8B49;',
        '  --kt-r-accent-text: #EC8B49;',
        '  --kt-r-accent-contrast: #100F0F;',
        '  --kt-r-accent-soft: rgba(218, 112, 44, 0.13);',
        '  --kt-r-accent-soft-2: #40200D;',
        '  --kt-r-accent-border: rgba(218, 112, 44, 0.46);',
        '  --kt-r-success: #A0AF54;',
        '  --kt-r-success-bg: rgba(135, 154, 57, 0.14);',
        '  --kt-r-danger: #E8705F;',
        '  --kt-r-danger-bg: rgba(209, 77, 65, 0.12);',
        '  --kt-r-danger-border: rgba(209, 77, 65, 0.34);',
        '  --kt-r-danger-solid: #AF3029;',
        '  --kt-r-danger-solid-hover: #C03E35;',
        '  --kt-r-on-danger: #FFFCF0;',
        '  --kt-r-warn: #DFB431;',
        '  --kt-r-warn-bg: rgba(208, 162, 21, 0.13);',
        '  --kt-r-warn-border: rgba(208, 162, 21, 0.3);',
        '  --kt-r-info: #92BFDB;',
        '  --kt-r-info-bg: rgba(67, 133, 190, 0.14);',
        '  --kt-r-cyan: #3AA99F;',
        '  --kt-r-cyan-bg: rgba(58, 169, 159, 0.13);',
        '  --kt-r-card-shadow: 0 1px 0 rgba(255, 255, 255, 0.025) inset, 0 8px 20px -14px rgba(0, 0, 0, 0.6);',
        '  --kt-r-switch-thumb-off: #CECDC3;',
        '  --kt-r-pop-shadow: 0 24px 64px rgba(0, 0, 0, 0.62), 0 4px 16px rgba(0, 0, 0, 0.4);',
        '  --kt-r-tab-ind-bg: linear-gradient(135deg, rgba(218, 112, 44, 0.28), rgba(218, 112, 44, 0.12)), #282726;',
        '  --kt-r-tab-ind-border: rgba(236, 139, 73, 0.72);',
        '  --kt-r-tab-ind-shadow: 0 4px 20px -4px rgba(218, 112, 44, 0.4), inset 0 1px 0 rgba(255, 255, 255, 0.08);',
        '}',
        '.kt-rewind-tidy { box-sizing: border-box; display: flex; flex-direction: column; gap: 12px; width: 100%; max-width: 100%; min-width: 0; padding: 16px; border-radius: 20px; border: 1px solid var(--kt-r-border); background: var(--kt-r-bg-canvas); color: var(--kt-r-text); font-family: var(--dsw-font-family, inherit); font-size: 13px; line-height: 1.55; }',
        '.kt-rewind-tidy *, .kt-r-modal-frame *, .kt-r-toast-fallback * { box-sizing: border-box; }',
        '.kt-rewind-tidy button, .kt-r-modal-frame button, .kt-rewind-tidy input, .kt-rewind-tidy textarea, .kt-rewind-tidy select { font-family: inherit; touch-action: manipulation; -webkit-tap-highlight-color: transparent; }',
        '.kt-rewind-tidy button:focus-visible, .kt-r-modal-frame button:focus-visible { outline: 2px solid var(--kt-r-accent); outline-offset: 2px; }',
        '.kt-rewind-tidy h3 { margin: 0; }',
        '.kt-r-topbar { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 2px 2px 0; }',
        '.kt-r-brand { display: flex; align-items: center; gap: 9px; min-width: 0; }',
        '.kt-r-brand-mark { flex: none; width: 28px; height: 28px; border-radius: 8px; display: grid; place-items: center; background: var(--kt-r-accent-soft-2); color: var(--kt-r-accent-text); border: 1px solid var(--kt-r-accent-border); }',
        '.kt-r-title { margin: 0; font-size: 17px; line-height: 24px; font-weight: 600; letter-spacing: -0.01em; color: var(--kt-r-text-strong); text-wrap: balance; }',
        '.kt-r-status-pill { display: inline-flex; align-items: center; gap: 6px; height: 24px; padding: 0 9px; border-radius: 999px; background: var(--kt-r-bg-card); border: 1px solid var(--kt-r-border-strong); color: var(--kt-r-text-muted); font-size: 11.5px; line-height: 22px; white-space: nowrap; flex: none; }',
        '.kt-r-dot { width: 6px; height: 6px; border-radius: 50%; flex: none; background: currentColor; corner-shape: round; }',
        '.kt-r-dot-good { color: var(--kt-r-success); }',
        '.kt-r-dot-accent { color: var(--kt-r-accent-text); }',
        '.kt-r-dot-warn { color: var(--kt-r-warn); }',
        '.kt-r-tabs { position: relative; display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 2px; padding: 3px; border-radius: 12px; background: var(--kt-r-bg-card); border: 1px solid var(--kt-r-border); }',
        '.kt-r-tabs-ind { position: absolute; top: 3px; bottom: 3px; left: 0; width: calc((100% - 12px) / 4); border-radius: 9px; background: var(--kt-r-tab-ind-bg); border: 1px solid var(--kt-r-tab-ind-border); box-shadow: var(--kt-r-tab-ind-shadow); transform: translate3d(0, 0, 0); pointer-events: none; will-change: transform; }',
        '.kt-r-stage { position: relative; width: 100%; min-width: 0; }',
        '.kt-r-stage-item { width: 100%; min-width: 0; }',
        '.kt-r-stage-item[data-exiting="true"] { position: absolute; left: 0; right: 0; top: 0; pointer-events: none; }',
        '.kt-r-collapse { height: 0; opacity: 0; }',
        '.kt-r-collapse-inner { min-width: 0; }',
        '.kt-r-tab { position: relative; z-index: 1; display: flex; align-items: center; justify-content: center; gap: 5px; height: 34px; min-width: 0; padding: 0 4px; border: 0; border-radius: 9px; background: transparent; color: var(--kt-r-text-muted); font-size: 12.5px; font-weight: 500; line-height: 20px; cursor: pointer; white-space: nowrap; transition: color 300ms var(--kt-r-ease-drawer), background-color 140ms ease, transform 200ms var(--kt-r-spring); }',
        '.kt-rewind-cg-banner, .kt-rewind-cg-banner button, .kt-rewind-cg-banner input { font-family: var(--dsw-font-family, inherit); }',
        '.kt-rewind-cg-banner *, .kt-rewind-cg-banner { box-sizing: border-box; }',
        '.kt-r-tab[aria-selected="true"] { color: var(--kt-r-text-strong); font-weight: 600; }',
        '.kt-r-tab:active { transform: scale(0.95); }',
        '.kt-r-tab svg { flex: none; opacity: 0.85; transition: color 240ms var(--kt-r-ease-drawer), opacity 160ms ease; }',
        '.kt-r-tab[aria-selected="true"] svg { color: var(--kt-r-accent-text); opacity: 1; }',
        '.kt-r-tab-count { display: inline-flex; align-items: center; justify-content: center; min-width: 17px; height: 17px; padding: 0 5px; border-radius: 999px; background: var(--kt-r-accent-soft); color: var(--kt-r-accent-text); font-size: 10.5px; font-weight: 600; line-height: 17px; font-variant-numeric: tabular-nums; }',
        '.kt-r-tab-count-neutral { background: var(--kt-r-bg-hover); color: var(--kt-r-text-muted); }',
        '.kt-r-panel { display: flex; flex-direction: column; gap: 12px; min-width: 0; }',
        '.kt-r-card { display: flex; flex-direction: column; gap: 12px; min-width: 0; padding: 14px 15px; border-radius: 14px; background: var(--kt-r-bg-card); border: 1px solid var(--kt-r-border); box-shadow: var(--kt-r-card-shadow); }',
        '.kt-r-card-hero { background: var(--kt-r-bg-card); border-color: var(--kt-r-border); }',
        '.kt-r-card-hero[data-pending="true"] { background: radial-gradient(120% 160% at 0% 0%, var(--kt-r-accent-soft) 0%, transparent 58%), var(--kt-r-bg-card); border-color: var(--kt-r-accent-border); }',
        '.kt-r-card-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; min-width: 0; }',
        '.kt-r-card-head-left { display: flex; align-items: center; gap: 8px; min-width: 0; }',
        '.kt-r-card-title { font-size: 13.5px; font-weight: 600; line-height: 20px; color: var(--kt-r-text-strong); text-wrap: balance; }',
        '.kt-r-card-sub { margin: 2px 0 0; font-size: 12px; line-height: 18px; color: var(--kt-r-text-muted); }',
        '.kt-r-card-right { display: flex; align-items: center; justify-content: flex-end; gap: 6px; flex-shrink: 0; flex-wrap: wrap; }',
        '.kt-r-badge { display: inline-flex; align-items: center; gap: 4px; min-height: 21px; padding: 0 8px; border-radius: 999px; font-size: 11px; font-weight: 500; line-height: 19px; white-space: nowrap; border: 1px solid transparent; flex: none; }',
        '.kt-r-badge-neutral { background: var(--kt-r-bg-hover); color: var(--kt-r-text-muted); }',
        '.kt-r-badge-accent { background: var(--kt-r-accent-soft); color: var(--kt-r-accent-text); border-color: var(--kt-r-accent-border); }',
        '.kt-r-badge-good { background: var(--kt-r-success-bg); color: var(--kt-r-success); }',
        '.kt-r-badge-warn { background: var(--kt-r-warn-bg); color: var(--kt-r-warn); }',
        '.kt-r-badge-danger { background: var(--kt-r-danger-bg); color: var(--kt-r-danger); }',
        '.kt-r-badge-info { background: var(--kt-r-info-bg); color: var(--kt-r-info); }',
        '.kt-r-badge-cyan { background: var(--kt-r-cyan-bg); color: var(--kt-r-cyan); }',
        '.kt-r-icon-tile { flex: none; width: 28px; height: 28px; border-radius: 8px; display: grid; place-items: center; background: var(--kt-r-accent-soft-2); color: var(--kt-r-accent-text); }',
        '.kt-r-icon-tile-accent { background: var(--kt-r-accent-soft); color: var(--kt-r-accent-text); }',
        '.kt-r-icon-tile-good { background: var(--kt-r-success-bg); color: var(--kt-r-success); }',
        '.kt-r-icon-tile-warn { background: var(--kt-r-warn-bg); color: var(--kt-r-warn); }',
        '.kt-r-icon-tile-danger { background: var(--kt-r-danger-bg); color: var(--kt-r-danger); }',
        '.kt-r-icon-tile-info { background: var(--kt-r-info-bg); color: var(--kt-r-info); }',
        '.kt-r-icon-tile-cyan { background: var(--kt-r-cyan-bg); color: var(--kt-r-cyan); }',
        '.kt-r-icon-tile-neutral { background: var(--kt-r-bg-hover); color: var(--kt-r-text-muted); }',
        '.kt-r-btn { appearance: none; display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 32px; min-width: 0; padding: 0 12px; border-radius: 8px; border: 1px solid var(--kt-r-border-strong); background: var(--kt-r-bg-raised); color: var(--kt-r-text); font-size: 12.5px; font-weight: 500; line-height: 1; cursor: pointer; white-space: nowrap; flex-shrink: 0; transition: transform 220ms var(--kt-r-spring), background-color 140ms ease, border-color 140ms ease, color 140ms ease; }',
        '.kt-r-btn:active:not(:disabled) { transform: scale(0.94); }',
        '.kt-r-btn:disabled { opacity: 0.5; cursor: default; }',
        '.kt-r-btn-sm { height: 28px; padding: 0 10px; font-size: 12px; border-radius: 7px; }',
        '.kt-r-btn-ghost { background: transparent; border-color: transparent; color: var(--kt-r-text-muted); }',
        '.kt-r-btn-primary { background: var(--kt-r-accent); border-color: var(--kt-r-accent); color: var(--kt-r-accent-contrast); font-weight: 600; }',
        '.kt-r-btn-danger-ghost { background: transparent; border-color: var(--kt-r-danger-border); color: var(--kt-r-danger); }',
        '.kt-r-btn-danger-solid { background: var(--kt-r-danger-solid); border-color: var(--kt-r-danger-solid); color: var(--kt-r-on-danger); font-weight: 600; }',
        '.kt-r-btn-warn-outline { background: transparent; border-color: var(--kt-r-warn-border); color: var(--kt-r-warn); }',
        '@media (hover: hover) {',
        '  .kt-r-btn:hover:not(:disabled) { background: var(--kt-r-bg-hover); }',
        '  .kt-r-btn-ghost:hover:not(:disabled) { background: var(--kt-r-bg-hover); color: var(--kt-r-text); }',
        '  .kt-r-btn-primary:hover:not(:disabled) { background: var(--kt-r-accent-hover); border-color: var(--kt-r-accent-hover); }',
        '  .kt-r-btn-danger-solid:hover:not(:disabled) { background: var(--kt-r-danger-solid-hover); border-color: var(--kt-r-danger-solid-hover); }',
        '  .kt-r-btn-danger-ghost:hover:not(:disabled) { background: var(--kt-r-danger-bg); }',
        '  .kt-r-btn-warn-outline:hover:not(:disabled) { background: var(--kt-r-warn-bg); }',
        '  .kt-r-mode-card:hover:not(:disabled) { border-color: var(--kt-r-accent-border); }',
        '  .kt-r-preset-card:hover:not(:disabled) { border-color: var(--kt-r-accent-border); }',
        '  .kt-r-chip:hover:not(:disabled) { border-color: var(--kt-r-accent-border); color: var(--kt-r-accent-text); }',
        '  .kt-r-icon-btn:hover:not(:disabled) { background: var(--kt-r-bg-hover); color: var(--kt-r-text-strong); }',
        '  .kt-r-disclosure:hover { background: var(--kt-r-bg-hover); }',
        '}',
        '@media (hover: hover) and (pointer: fine) {',
        '  .kt-r-mode-card:hover:not(:disabled):not([data-active="true"]), .kt-r-preset-card:hover:not(:disabled):not([data-active="true"]) { transform: translateY(-1px); }',
        '}',
        '.kt-r-icon-btn { appearance: none; display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; padding: 0; border: 0; border-radius: 7px; background: transparent; color: var(--kt-r-text-muted); cursor: pointer; flex: none; transition: transform 140ms var(--kt-r-ease-out), background-color 140ms ease, color 140ms ease; }',
        '.kt-r-icon-btn:active:not(:disabled) { transform: scale(0.95); }',
        '.kt-r-icon-btn:disabled { opacity: 0.45; cursor: default; }',
        '.kt-r-spin { display: inline-block; width: 12px; height: 12px; border: 1.5px solid currentColor; border-top-color: transparent; border-radius: 50%; flex: none; animation: kt-r-rotate 0.65s linear infinite; corner-shape: round; }',
        '@keyframes kt-r-rotate { to { transform: rotate(360deg); } }',
        '.kt-r-mode-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }',
        '.kt-r-mode-card { appearance: none; display: flex; flex-direction: column; gap: 6px; min-width: 0; padding: 12px; border-radius: 10px; border: 1px solid var(--kt-r-border-strong); background: var(--kt-r-bg-well); color: var(--kt-r-text); text-align: left; cursor: pointer; transition: transform 240ms var(--kt-r-spring), background-color 200ms ease, border-color 200ms ease, box-shadow 240ms ease; }',
        '.kt-r-mode-card:active:not(:disabled) { transform: scale(0.96); }',
        '.kt-r-mode-card:disabled { cursor: default; }',
        '.kt-r-mode-card[data-active="true"] { background: var(--kt-r-accent-soft); border-color: var(--kt-r-accent); box-shadow: 0 0 0 3px var(--kt-r-accent-soft); }',
        '.kt-r-mode-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-width: 0; }',
        '.kt-r-mode-name { display: flex; align-items: center; gap: 6px; font-size: 13px; font-weight: 600; color: var(--kt-r-text-strong); min-width: 0; flex-wrap: wrap; }',
        '.kt-r-radio { flex: none; width: 16px; height: 16px; border-radius: 50%; border: 1.5px solid var(--kt-r-border-strong); background: var(--kt-r-bg-well); display: grid; place-items: center; corner-shape: round; transition: border-color 140ms ease; }',
        '.kt-r-mode-card[data-active="true"] .kt-r-radio { border-color: var(--kt-r-accent); }',
        '.kt-r-radio::after { content: ""; width: 8px; height: 8px; border-radius: 50%; background: var(--kt-r-accent); opacity: 0; transform: scale(0.3); transition: opacity 140ms ease, transform 320ms var(--kt-r-spring); corner-shape: round; }',
        '.kt-r-mode-card[data-active="true"] .kt-r-radio::after { opacity: 1; transform: scale(1); }',
        '.kt-r-mode-desc { font-size: 12px; line-height: 18px; color: var(--kt-r-text-muted); text-wrap: pretty; }',
        '.kt-r-preset-tag { position: absolute; top: 9px; right: 9px; font-size: 10px; line-height: 16px; padding: 0 5px; border-radius: 4px; background: var(--kt-r-accent-soft); color: var(--kt-r-accent-text); font-weight: 600; }',
        '.kt-r-fact-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; padding-top: 10px; border-top: 0.5px solid var(--kt-r-border); font-size: 11.5px; color: var(--kt-r-text-muted); }',
        '.kt-r-fact { display: inline-flex; align-items: center; gap: 5px; }',
        '.kt-r-fact svg { color: var(--kt-r-cyan); flex: none; }',
        '.kt-r-threshold-hero { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }',
        '.kt-r-big-num { font-size: 24px; line-height: 28px; font-weight: 600; letter-spacing: -0.02em; color: var(--kt-r-accent-text); font-variant-numeric: tabular-nums; white-space: nowrap; }',
        '.kt-r-gauge-box { display: flex; flex-direction: column; gap: 4px; padding: 10px 12px 8px; border-radius: 10px; background: var(--kt-r-bg-well); border: 1px solid var(--kt-r-border); }',
        '.kt-r-range { -webkit-appearance: none; appearance: none; width: 100%; height: 24px; margin: 0; background: transparent; cursor: pointer; }',
        '.kt-r-range::-webkit-slider-runnable-track { height: 6px; border-radius: 999px; background: linear-gradient(to right, var(--kt-r-accent) 0 var(--kt-r-pct), var(--kt-r-bg-hover) var(--kt-r-pct) 100%); }',
        '.kt-r-range::-webkit-slider-thumb { -webkit-appearance: none; appearance: none; width: 18px; height: 18px; margin-top: -6px; border-radius: 50%; background: var(--kt-r-bg-raised); border: 2.5px solid var(--kt-r-accent); box-shadow: 0 1px 4px rgba(0,0,0,0.32); transition: transform 120ms var(--kt-r-ease-out); corner-shape: round; }',
        '.kt-r-range::-moz-range-track { height: 6px; border-radius: 999px; background: var(--kt-r-bg-hover); }',
        '.kt-r-range::-moz-range-progress { height: 6px; border-radius: 999px; background: var(--kt-r-accent); }',
        '.kt-r-range::-moz-range-thumb { width: 14px; height: 14px; border-radius: 50%; background: var(--kt-r-bg-raised); border: 2.5px solid var(--kt-r-accent); box-shadow: 0 1px 4px rgba(0,0,0,0.32); }',
        '@media (hover: hover) { .kt-r-range:hover::-webkit-slider-thumb { transform: scale(1.1); } }',
        '.kt-r-range:active::-webkit-slider-thumb { transform: scale(1.14); }',
        '.kt-r-range[data-native="true"]::-webkit-slider-runnable-track { background: linear-gradient(to right, var(--kt-r-text-dim) 0 var(--kt-r-pct), var(--kt-r-bg-hover) var(--kt-r-pct) 100%); }',
        '.kt-r-range[data-native="true"]::-webkit-slider-thumb { border-color: var(--kt-r-text-muted); }',
        '.kt-r-range[data-native="true"]::-moz-range-progress { background: var(--kt-r-text-dim); }',
        '.kt-r-range:focus-visible { outline: none; }',
        '.kt-r-range:focus-visible::-webkit-slider-thumb { box-shadow: 0 0 0 4px var(--kt-r-accent-soft), 0 0 0 6px var(--kt-r-accent); }',
        '.kt-r-range:focus-visible::-moz-range-thumb { box-shadow: 0 0 0 4px var(--kt-r-accent-soft), 0 0 0 6px var(--kt-r-accent); }',
        '.kt-r-scale { display: flex; justify-content: space-between; font-size: 10.5px; color: var(--kt-r-text-dim); font-variant-numeric: tabular-nums; }',
        '.kt-r-chip-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }',
        '.kt-r-chip { appearance: none; display: inline-flex; align-items: center; justify-content: center; gap: 4px; height: 27px; padding: 0 10px; border-radius: 999px; border: 1px solid var(--kt-r-border-strong); background: var(--kt-r-bg-raised); color: var(--kt-r-text-muted); font-size: 12px; font-weight: 500; cursor: pointer; white-space: nowrap; transition: transform 200ms var(--kt-r-spring), background-color 140ms ease, border-color 140ms ease, color 140ms ease; }',
        '.kt-r-chip:active:not(:disabled) { transform: scale(0.92); }',
        '.kt-r-chip[aria-pressed="true"] { background: var(--kt-r-accent-soft); border-color: var(--kt-r-accent); color: var(--kt-r-accent-text); font-weight: 600; }',
        '.kt-r-chip:disabled { opacity: 0.55; cursor: default; }',
        '.kt-r-num-inline { display: inline-flex; align-items: center; gap: 6px; }',
        '.kt-r-input { box-sizing: border-box; height: 32px; padding: 0 10px; border-radius: 8px; border: 1px solid var(--kt-r-border-strong); background: var(--kt-r-bg-well); color: var(--kt-r-text); font-size: 13px; line-height: 1.4; transition: border-color 140ms ease, box-shadow 140ms ease; }',
        '.kt-r-input:focus { outline: none; border-color: var(--kt-r-accent); box-shadow: 0 0 0 3px var(--kt-r-accent-soft); }',
        '.kt-r-input[aria-invalid="true"] { border-color: var(--kt-r-danger); }',
        '.kt-r-input-num { width: 72px; text-align: center; font-variant-numeric: tabular-nums; font-weight: 600; -moz-appearance: textfield; }',
        '.kt-r-input-num::-webkit-inner-spin-button, .kt-r-input-num::-webkit-outer-spin-button { -webkit-appearance: none; margin: 0; }',
        '.kt-r-input-suffix { color: var(--kt-r-text-muted); font-size: 12px; }',
        '.kt-r-textarea { width: 100%; min-height: 136px; box-sizing: border-box; padding: 10px 12px; border-radius: 10px; border: 1px solid var(--kt-r-border-strong); background: var(--kt-r-bg-well); color: var(--kt-r-text); font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 12px; line-height: 1.65; resize: vertical; }',
        '.kt-r-textarea:focus { outline: none; border-color: var(--kt-r-accent); box-shadow: 0 0 0 3px var(--kt-r-accent-soft); }',
        '.kt-r-preview-box { padding: 10px 12px; border-radius: 10px; background: var(--kt-r-bg-well); border: 1px solid var(--kt-r-border); font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 12px; line-height: 1.6; color: var(--kt-r-text); white-space: pre-wrap; overflow-wrap: anywhere; max-height: 92px; overflow: hidden; position: relative; }',
        '.kt-r-preview-fade { position: absolute; left: 0; right: 0; bottom: 0; height: 26px; background: linear-gradient(to bottom, transparent, var(--kt-r-bg-well)); pointer-events: none; }',
        '.kt-r-path-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 8px 6px 10px; border-radius: 8px; background: var(--kt-r-bg-well); border: 1px solid var(--kt-r-border); font-size: 11px; color: var(--kt-r-text-muted); }',
        '.kt-r-path-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace); }',
        '.kt-r-switch-list { display: flex; flex-direction: column; gap: 8px; }',
        '.kt-r-switch-row { display: flex; align-items: center; justify-content: space-between; gap: 14px; min-width: 0; padding: 11px 12px; border-radius: 10px; background: var(--kt-r-bg-well); border: 1px solid var(--kt-r-border); cursor: pointer; transition: border-color 140ms ease, background-color 140ms ease; }',
        '.kt-r-switch-row:focus-within { border-color: var(--kt-r-accent); box-shadow: 0 0 0 3px var(--kt-r-accent-soft); }',
        '.kt-r-switch-row[data-tone="warn"] { border-color: var(--kt-r-warn-border); background: var(--kt-r-warn-bg); }',
        '.kt-r-switch-text { display: flex; flex-direction: column; gap: 3px; min-width: 0; flex: 1; }',
        '.kt-r-switch-title { font-size: 13px; font-weight: 500; line-height: 18px; color: var(--kt-r-text-strong); }',
        '.kt-r-switch-desc { font-size: 11.5px; line-height: 17px; color: var(--kt-r-text-muted); }',
        '.kt-r-switch-row[data-tone="warn"] .kt-r-switch-desc { color: var(--kt-r-warn); }',
        '.kt-r-switch { appearance: none; -webkit-appearance: none; position: relative; flex: 0 0 auto; width: 40px; height: 22px; margin: 0; padding: 0; border-radius: 999px; corner-shape: round; border: 1px solid var(--kt-r-border-strong); background: var(--kt-r-bg-hover); cursor: pointer; transition: background-color 160ms ease, border-color 160ms ease; }',
        '.kt-r-switch::after { content: ""; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%; corner-shape: round; background: var(--kt-r-switch-thumb-off); box-shadow: 0 1px 3px rgba(0,0,0,0.28); transition: transform 300ms var(--kt-r-spring), background-color 180ms ease; }',
        '.kt-r-switch:checked { background: var(--kt-r-accent); border-color: var(--kt-r-accent); }',
        '.kt-r-switch:checked::after { transform: translateX(18px); background: #FFFCF0; }',
        '.kt-r-switch:focus-visible { outline: 2px solid var(--kt-r-accent); outline-offset: 3px; }',
        '.kt-r-switch:disabled { opacity: 0.55; cursor: default; }',
        '.kt-r-preset-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }',
        '.kt-r-preset-card { appearance: none; position: relative; display: flex; flex-direction: column; align-items: flex-start; gap: 3px; min-width: 0; padding: 10px; border-radius: 10px; border: 1px solid var(--kt-r-border-strong); background: var(--kt-r-bg-well); color: var(--kt-r-text); text-align: left; cursor: pointer; transition: transform 240ms var(--kt-r-spring), border-color 200ms ease, background-color 200ms ease, box-shadow 240ms ease; }',
        '.kt-r-preset-card:active:not(:disabled) { transform: scale(0.95); }',
        '.kt-r-preset-card[data-active="true"] { background: var(--kt-r-accent-soft); border-color: var(--kt-r-accent); box-shadow: 0 0 0 3px var(--kt-r-accent-soft); }',
        '.kt-r-preset-name { display: flex; align-items: center; gap: 4px; font-size: 12.5px; font-weight: 600; color: var(--kt-r-text-strong); white-space: nowrap; }',
        '.kt-r-preset-tagline { font-size: 11px; line-height: 16px; color: var(--kt-r-text-muted); }',
        '.kt-r-preset-check { position: absolute; top: 8px; right: 8px; color: var(--kt-r-accent-text); }',
        '.kt-r-effect-bar { display: flex; align-items: flex-start; gap: 8px; padding: 9px 11px; border-radius: 10px; background: var(--kt-r-bg-well); border: 1px solid var(--kt-r-border); font-size: 12px; line-height: 18px; color: var(--kt-r-text); }',
        '.kt-r-effect-bar[data-tone="warn"] { background: var(--kt-r-warn-bg); border-color: var(--kt-r-warn-border); }',
        '.kt-r-effect-bar[data-tone="warn"] .kt-r-effect-icon { color: var(--kt-r-warn); }',
        '.kt-r-effect-bar[data-tone="info"] .kt-r-effect-icon { color: var(--kt-r-accent-text); }',
        '.kt-r-effect-bar[data-tone="neutral"] .kt-r-effect-icon { color: var(--kt-r-text-muted); }',
        '.kt-r-effect-icon { flex: none; margin-top: 2px; display: inline-flex; }',
        '.kt-r-pipe { display: grid; grid-template-columns: minmax(0, 1.08fr) minmax(42px, 0.74fr) minmax(0, 1.08fr) minmax(42px, 0.74fr) minmax(0, 1.08fr) minmax(42px, 0.74fr) minmax(0, 1.08fr); align-items: stretch; gap: 0; }',
        '.kt-r-pipe-node { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 3px; min-width: 0; padding: 9px 4px 8px; border-radius: 10px; background: var(--kt-r-bg-well); border: 1px solid var(--kt-r-border); text-align: center; }',
        '.kt-r-pipe-node-name { font-size: 12px; font-weight: 600; color: var(--kt-r-text-strong); line-height: 16px; white-space: nowrap; }',
        '.kt-r-pipe-node-count { font-size: 11px; color: var(--kt-r-text-muted); font-variant-numeric: tabular-nums; line-height: 15px; white-space: nowrap; }',
        '.kt-r-pipe-mode { margin-top: 2px; font-size: 10px; line-height: 15px; padding: 0 5px; border-radius: 4px; font-weight: 500; white-space: nowrap; }',
        '.kt-r-pipe-mode-auto { background: var(--kt-r-success-bg); color: var(--kt-r-success); }',
        '.kt-r-pipe-mode-manual { background: var(--kt-r-bg-hover); color: var(--kt-r-text-muted); }',
        '.kt-r-pipe-mode-warn { background: var(--kt-r-warn-bg); color: var(--kt-r-warn); }',
        '.kt-r-pipe-link { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 6px; min-width: 0; padding: 0 3px; }',
        '.kt-r-pipe-pill { position: relative; z-index: 1; padding: 0 5px; height: 20px; line-height: 18px; border-radius: 999px; background: var(--kt-r-bg-card); border: 1px solid var(--kt-r-accent-border); color: var(--kt-r-accent-text); font-size: 10.5px; font-weight: 600; letter-spacing: -0.02em; font-variant-numeric: tabular-nums; white-space: nowrap; box-shadow: 0 0 0 2px var(--kt-r-bg-card); transition: background-color 200ms ease; }',
        '.kt-r-pipe-line { position: relative; width: 100%; height: 2px; background: var(--kt-r-border-strong); border-radius: 2px; }',
        '.kt-r-pipe-line::after { content: ""; position: absolute; right: -1px; top: -3px; width: 6px; height: 6px; border-top: 2px solid var(--kt-r-border-strong); border-right: 2px solid var(--kt-r-border-strong); transform: rotate(45deg); }',
        '.kt-r-disclosure { appearance: none; display: flex; align-items: center; justify-content: space-between; gap: 8px; width: 100%; min-height: 36px; padding: 6px 10px; border: 0; border-radius: 8px; background: transparent; color: var(--kt-r-text); font-size: 12.5px; font-weight: 500; cursor: pointer; text-align: left; transition: background-color 140ms ease; }',
        '.kt-r-disclosure-left { display: flex; align-items: center; gap: 8px; min-width: 0; }',
        '.kt-r-chev { display: inline-flex; color: var(--kt-r-text-muted); transition: transform 160ms var(--kt-r-ease-out); flex: none; }',
        '.kt-r-chev[data-open="true"] { transform: rotate(90deg); }',
        '.kt-r-collapse-body { padding-top: 8px; display: flex; flex-direction: column; gap: 10px; }',
        '.kt-r-grid-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }',
        '.kt-r-num-field { display: flex; flex-direction: column; gap: 6px; min-width: 0; padding: 10px; border-radius: 10px; background: var(--kt-r-bg-well); border: 1px solid var(--kt-r-border); }',
        '.kt-r-num-field[data-invalid="true"] { border-color: var(--kt-r-danger); }',
        '.kt-r-num-label { font-size: 12px; font-weight: 500; color: var(--kt-r-text-strong); line-height: 16px; }',
        '.kt-r-num-hint { font-size: 11px; color: var(--kt-r-text-muted); line-height: 15px; }',
        '.kt-r-num-control { display: flex; align-items: center; gap: 8px; margin-top: 2px; }',
        '.kt-r-stepper { display: flex; align-items: center; flex: 1; min-width: 0; height: 32px; border: 1px solid var(--kt-r-border-strong); border-radius: 8px; background: var(--kt-r-bg-raised); overflow: hidden; transition: border-color 140ms ease, box-shadow 140ms ease; }',
        '.kt-r-stepper:focus-within { border-color: var(--kt-r-accent); box-shadow: 0 0 0 3px var(--kt-r-accent-soft); }',
        '.kt-r-num-field[data-invalid="true"] .kt-r-stepper { border-color: var(--kt-r-danger); }',
        '.kt-r-step-btn { appearance: none; flex: none; width: 30px; height: 100%; display: grid; place-items: center; border: 0; background: transparent; color: var(--kt-r-text-muted); cursor: pointer; }',
        '.kt-r-step-btn:focus-visible { outline: 2px solid var(--kt-r-accent); outline-offset: -2px; }',
        '.kt-r-step-btn:disabled { opacity: 0.4; cursor: default; }',
        '@media (hover: hover) { .kt-r-step-btn:hover:not(:disabled) { background: var(--kt-r-bg-hover); color: var(--kt-r-text); } }',
        '.kt-r-step-input { flex: 1; width: 100%; min-width: 0; height: 100%; border: 0; background: transparent; color: var(--kt-r-text); font-size: 13.5px; font-weight: 600; text-align: center; font-variant-numeric: tabular-nums; padding: 0 2px; -moz-appearance: textfield; }',
        '.kt-r-step-input:focus { outline: none; }',
        '.kt-r-step-input::-webkit-inner-spin-button, .kt-r-step-input::-webkit-outer-spin-button { -webkit-appearance: none; margin: 0; }',
        '.kt-r-num-unit { flex: none; font-size: 11.5px; color: var(--kt-r-text-muted); min-width: 24px; }',
        '.kt-r-field-err { font-size: 11px; line-height: 15px; color: var(--kt-r-danger); }',
        '.kt-r-savebar { display: flex; align-items: center; justify-content: space-between; gap: 10px; min-height: 48px; padding: 8px 10px 8px 12px; border-radius: 10px; background: var(--kt-r-bg-well); border: 1px solid var(--kt-r-border); transition: border-color 160ms ease, background-color 160ms ease, box-shadow 200ms var(--kt-r-ease-out); }',
        '.kt-r-savebar[data-dirty="true"] { position: sticky; bottom: 4px; z-index: 4; border-color: var(--kt-r-accent-border); background: var(--kt-r-bg-raised); box-shadow: var(--kt-r-pop-shadow); }',
        '.kt-r-savebar-status { display: flex; align-items: center; gap: 7px; min-width: 0; font-size: 12px; color: var(--kt-r-text-muted); }',
        '.kt-r-savebar-actions { display: flex; align-items: center; gap: 8px; flex: none; }',
        '.kt-r-hero-stats { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }',
        '.kt-r-stat-tile { min-width: 0; padding: 9px 10px; border-radius: 10px; background: var(--kt-r-bg-well); border: 1px solid var(--kt-r-border); }',
        '.kt-r-stat-label { font-size: 11px; color: var(--kt-r-text-muted); line-height: 15px; }',
        '.kt-r-stat-value { margin-top: 2px; font-size: 16px; font-weight: 600; line-height: 22px; color: var(--kt-r-text-strong); font-variant-numeric: tabular-nums; white-space: nowrap; }',
        '.kt-r-stat-sub { font-size: 11px; color: var(--kt-r-text-dim); font-variant-numeric: tabular-nums; white-space: nowrap; }',
        '.kt-r-hero-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }',
        '.kt-r-row-list { display: flex; flex-direction: column; }',
        '.kt-r-item-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; min-width: 0; padding: 9px 0; border-top: 0.5px solid var(--kt-r-border); }',
        '.kt-r-item-row:first-child { border-top: 0; }',
        '.kt-r-item-main { display: flex; align-items: center; gap: 9px; min-width: 0; flex: 1; }',
        '.kt-r-item-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1; }',
        '.kt-r-item-title { font-size: 12.5px; font-weight: 500; line-height: 18px; color: var(--kt-r-text-strong); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
        '.kt-r-item-meta { font-size: 11px; line-height: 16px; color: var(--kt-r-text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-variant-numeric: tabular-nums; }',
        '.kt-r-item-actions { display: flex; align-items: center; gap: 6px; flex: none; }',
        '.kt-r-audit-ico { flex: none; width: 28px; height: 28px; border-radius: 8px; display: grid; place-items: center; background: var(--kt-r-bg-hover); color: var(--kt-r-text-muted); }',
        '.kt-r-empty { display: flex; flex-direction: column; align-items: center; gap: 6px; padding: 18px 12px; text-align: center; border-radius: 10px; background: var(--kt-r-bg-well); border: 1px dashed var(--kt-r-border-strong); }',
        '.kt-r-empty-title { font-size: 12.5px; font-weight: 500; color: var(--kt-r-text); }',
        '.kt-r-empty-desc { font-size: 11.5px; color: var(--kt-r-text-muted); line-height: 17px; max-width: 36ch; }',
        '.kt-r-notice { display: flex; align-items: flex-start; gap: 8px; padding: 10px 12px; border-radius: 10px; font-size: 12px; line-height: 18px; border: 1px solid; animation: kt-r-notice-in 180ms var(--kt-r-ease-out); }',
        '.kt-r-notice-error { background: var(--kt-r-danger-bg); border-color: var(--kt-r-danger-border); color: var(--kt-r-danger); }',
        '.kt-r-notice-info { background: var(--kt-r-info-bg); border-color: var(--kt-r-border-strong); color: var(--kt-r-text); }',
        '.kt-r-notice-text { min-width: 0; flex: 1; overflow-wrap: anywhere; }',
        '.kt-r-notice-close { flex: none; margin: -2px -4px 0 0; }',
        '@keyframes kt-r-notice-in { from { opacity: 0; transform: translateY(-4px); } to { opacity: 1; transform: translateY(0); } }',
        '.kt-r-loading { display: flex; align-items: center; gap: 10px; padding: 28px 12px; justify-content: center; color: var(--kt-r-text-muted); font-size: 12.5px; }',
        '.kt-r-more-btn { width: 100%; justify-content: center; margin-top: 4px; }',
        '.kt-r-modal-shell { width: min(500px, 100%) !important; max-height: min(700px, calc(100vh - 56px)) !important; padding: 0 !important; gap: 0 !important; border: 0 !important; border-radius: 20px !important; background: transparent !important; box-shadow: none !important; overflow: visible !important; }',
        '.kt-r-modal-shell:focus { outline: none; }',
        '.kt-r-modal-frame { display: flex; flex-direction: column; min-height: 0; max-height: min(700px, calc(100vh - 56px)); width: 100%; color: var(--kt-r-text); font-family: var(--dsw-font-family, inherit); font-size: 13px; line-height: 1.55; background: var(--kt-r-bg-card); border: 1px solid var(--kt-r-border-strong); border-radius: 20px; box-shadow: var(--kt-r-pop-shadow); overflow: hidden; transform-origin: center; opacity: 1; transform: translate3d(0, 0, 0) scale(1); transition: opacity 300ms var(--kt-r-ease-out), transform 360ms var(--kt-r-spring); }',
        '.kt-r-modal-frame[data-mounted="false"] { opacity: 0; transform: translate3d(0, 24px, 0) scale(0.9); }',
        '.kt-r-modal-frame[data-state="closed"] { opacity: 0; transform: translate3d(0, 12px, 0) scale(0.94); }',
        '.kt-r-modal-frame[data-state="closed"] { transition: opacity 170ms var(--kt-r-ease-out), transform 170ms var(--kt-r-ease-out); pointer-events: none; }',
        '.kt-r-modal-head { flex: none; display: flex; align-items: flex-start; gap: 11px; padding: 18px 20px 12px; }',
        '.kt-r-modal-head-text { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }',
        '.kt-r-modal-title { margin: 0; font-size: 15.5px; line-height: 22px; font-weight: 600; color: var(--kt-r-text-strong); text-wrap: balance; }',
        '.kt-r-modal-sub { margin: 0; font-size: 12px; line-height: 18px; color: var(--kt-r-text-muted); }',
        '.kt-r-modal-scroll { flex: 1 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: 2px 20px 4px; display: flex; flex-direction: column; gap: 12px; }',
        '.kt-r-modal-foot { flex: none; display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 8px; padding: 14px 20px 18px; border-top: 0.5px solid var(--kt-r-border); }',
        '.kt-r-modal-foot-left { margin-right: auto; }',
        '.kt-r-bullet-list { display: flex; flex-direction: column; gap: 8px; margin: 0; padding: 0; list-style: none; }',
        '.kt-r-bullet { display: flex; align-items: flex-start; gap: 8px; font-size: 12.5px; line-height: 19px; color: var(--kt-r-text); }',
        '.kt-r-bullet-ico { flex: none; margin-top: 2px; color: var(--kt-r-accent-text); display: inline-flex; }',
        '.kt-r-preview-list { max-height: 210px; overflow-y: auto; overscroll-behavior: contain; border-radius: 10px; border: 1px solid var(--kt-r-border); background: var(--kt-r-bg-well); padding: 4px 11px; }',
        '.kt-r-fallback-root { position: fixed; inset: 0; z-index: 1200; display: flex; align-items: center; justify-content: center; padding: 24px; background: rgba(0,0,0,0.5); }',
        '.kt-r-diff-chips { display: flex; flex-wrap: wrap; gap: 6px; }',
        '.kt-r-loading-inline { display: inline-flex; align-items: center; gap: 6px; }',
        '@media (max-width: 520px) {',
        '  .kt-rewind-tidy { padding: 12px; border-radius: 16px; }',
        '  .kt-r-card { padding: 12px; }',
        '  .kt-r-mode-grid { grid-template-columns: minmax(0, 1fr); }',
        '  .kt-r-preset-grid { grid-template-columns: minmax(0, 1fr); }',
        '  .kt-r-grid-2 { grid-template-columns: minmax(0, 1fr); }',
        '  .kt-r-hero-stats { grid-template-columns: repeat(3, minmax(0, 1fr)); }',
        '  .kt-r-tab { font-size: 12px; gap: 4px; padding: 0 4px; }',
        '}',
        /* 以下 3 个类供「交接」弹窗表单复用（保持既有 HandoffDialog 样式稳定）。 */
        '.kt-rewind-tidy-field { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: var(--kt-r-text-muted); }',
        '.kt-rewind-tidy-input { width: 100%; box-sizing: border-box; height: 32px; padding: 0 10px; border-radius: 8px; border: 1px solid var(--kt-r-border-strong); background: var(--kt-r-bg-well); color: var(--kt-r-text); font: inherit; font-size: 13px; }',
        '.kt-rewind-tidy-meta { color: var(--kt-r-text-muted); font-size: 12px; }',
      ].join('\n')

      var HANDOFF_STYLES = [
        '.kt-h-source-card { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 12px; border-radius: 12px; background: var(--kt-r-bg-well); border: 1px solid var(--kt-r-border); }',
        '.kt-h-source-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; }',
        '.kt-h-source-kicker { font-size: 11px; color: var(--kt-r-text-muted); line-height: 15px; }',
        '.kt-h-source-title { font-size: 13px; font-weight: 600; color: var(--kt-r-text-strong); line-height: 19px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
        '.kt-h-field { display: flex; flex-direction: column; gap: 7px; min-width: 0; }',
        '.kt-h-label-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; min-width: 0; }',
        '.kt-h-label-meta { font-size: 11px; color: var(--kt-r-text-dim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 58%; font-variant-numeric: tabular-nums; }',
        '.kt-h-helper { font-size: 11.5px; line-height: 17px; color: var(--kt-r-text-muted); text-wrap: pretty; }',
        '.kt-h-shortcut-hint { margin-right: auto; font-size: 11px; color: var(--kt-r-text-dim); white-space: nowrap; }',
        '.kt-h-select-wrap { position: relative; min-width: 0; width: 100%; }',
        '.kt-h-select-btn { appearance: none; width: 100%; min-height: 40px; display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 8px 12px; border-radius: 10px; border: 1px solid var(--kt-r-border-strong); background: var(--kt-r-bg-well); color: var(--kt-r-text); font: inherit; cursor: pointer; text-align: left; transition: border-color 160ms ease, box-shadow 160ms ease, transform 220ms var(--kt-r-spring); touch-action: manipulation; -webkit-tap-highlight-color: transparent; }',
        '.kt-h-select-btn:active:not(:disabled) { transform: scale(0.985); }',
        '.kt-h-select-btn:disabled { opacity: 0.55; cursor: default; }',
        '.kt-h-select-btn[aria-expanded="true"] { border-color: var(--kt-r-accent); box-shadow: 0 0 0 3px var(--kt-r-accent-soft); }',
        '.kt-h-select-btn:focus-visible { outline: 2px solid var(--kt-r-accent); outline-offset: 2px; }',
        '.kt-h-select-main { min-width: 0; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; font-weight: 500; color: var(--kt-r-text-strong); }',
        '.kt-h-select-right { display: flex; align-items: center; gap: 8px; flex: none; min-width: 0; max-width: 52%; }',
        '.kt-h-select-sub { font-size: 11px; color: var(--kt-r-text-muted); font-family: var(--ds-font-family-code, ui-monospace, monospace); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
        '.kt-h-chev { display: inline-flex; color: var(--kt-r-text-muted); transition: transform 240ms var(--kt-r-spring), color 160ms ease; flex: none; }',
        '.kt-h-chev.is-open { transform: rotate(180deg); color: var(--kt-r-accent-text); }',
        '.kt-h-menu { position: fixed; z-index: 1105; padding: 5px; border-radius: 12px; background: var(--kt-r-bg-card); border: 1px solid var(--kt-r-border-strong); box-shadow: var(--kt-r-pop-shadow); overflow-y: auto; overscroll-behavior: contain; animation: kt-h-menu-in 170ms var(--kt-r-ease-out); }',
        '@keyframes kt-h-menu-in { from { opacity: 0; transform: scale(0.96) translateY(var(--kt-h-menu-shift, -6px)); } to { opacity: 1; transform: scale(1) translateY(0); } }',
        '.kt-h-list { margin: 0; padding: 0; list-style: none; }',
        '.kt-h-menu-group { padding: 8px 9px 4px; font-size: 11px; font-weight: 600; color: var(--kt-r-text-muted); line-height: 16px; }',
        '.kt-h-menu-group:not(:first-child) { border-top: 0.5px solid var(--kt-r-border); margin-top: 4px; padding-top: 9px; }',
        '.kt-h-opt { display: flex; align-items: center; justify-content: space-between; gap: 10px; min-height: 34px; padding: 6px 9px; border-radius: 8px; cursor: pointer; transition: background-color 120ms ease; }',
        '.kt-h-opt[data-active="true"] { background: var(--kt-r-bg-hover); }',
        '.kt-h-opt[data-selected="true"] { background: var(--kt-r-accent-soft); }',
        '.kt-h-opt[data-selected="true"][data-active="true"] { background: var(--kt-r-accent-soft); }',
        '.kt-h-opt-text { display: flex; align-items: baseline; gap: 8px; min-width: 0; flex: 1; }',
        '.kt-h-opt-label { font-size: 12.5px; font-weight: 500; line-height: 18px; color: var(--kt-r-text-strong); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
        '.kt-h-opt[data-selected="true"] .kt-h-opt-label { color: var(--kt-r-accent-text); font-weight: 600; }',
        '.kt-h-opt-sub { font-size: 11px; color: var(--kt-r-text-muted); font-family: var(--ds-font-family-code, ui-monospace, monospace); flex: none; }',
        '.kt-h-opt-right { display: flex; align-items: center; gap: 6px; flex: none; }',
        '.kt-h-opt-check { color: var(--kt-r-accent-text); display: inline-flex; }',
        '.kt-h-efforts { display: flex; flex-wrap: wrap; gap: 7px; }',
        '.kt-h-eff-chip { height: 30px; padding: 0 12px; font-size: 12.5px; }',
        '.kt-h-suggest-row { display: flex; flex-wrap: wrap; gap: 6px; }',
        '.kt-h-suggest-chip { height: 24px; font-size: 11px; padding: 0 8px; background: transparent; }',
        '.kt-h-focus-textarea { width: 100%; min-height: 88px; box-sizing: border-box; padding: 10px 12px; border-radius: 10px; border: 1px solid var(--kt-r-border-strong); background: var(--kt-r-bg-well); color: var(--kt-r-text); font-family: var(--dsw-font-family, inherit); font-size: 13px; line-height: 1.55; resize: vertical; transition: border-color 160ms ease, box-shadow 160ms ease; }',
        '.kt-h-focus-textarea:focus { outline: none; border-color: var(--kt-r-accent); box-shadow: 0 0 0 3px var(--kt-r-accent-soft); }',
        '.kt-h-image-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 8px; flex-wrap: wrap; }',
        '.kt-h-image-list { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }',
        '.kt-h-image-thumb { position: relative; width: 56px; height: 56px; border-radius: 8px; overflow: hidden; border: 1px solid var(--kt-r-border-strong); background: var(--kt-r-bg-well); }',
        '.kt-h-image-thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }',
        '.kt-h-image-remove { position: absolute; top: 2px; right: 2px; width: 18px; height: 18px; border-radius: 50%; border: none; background: rgba(0,0,0,0.62); color: #fff; font-size: 12px; line-height: 18px; padding: 0; cursor: pointer; display: flex; align-items: center; justify-content: center; }',
        '.kt-h-image-remove:disabled { cursor: default; opacity: 0.6; }',
        '.kt-h-image-drop-active .kt-h-focus-textarea { border-color: var(--kt-r-accent); box-shadow: 0 0 0 3px var(--kt-r-accent-soft); }',
        '@media (hover: hover) and (pointer: fine) {',
        '  .kt-h-select-btn:hover:not(:disabled) { border-color: var(--kt-r-accent-border); }',
        '}',
      ].join('\n')

      function installStyles() {
        if (typeof document === 'undefined' || !document.head) return function () {}
        var existing = document.querySelector('style[data-kt-rewind-style]')
        if (existing) existing.remove()
        var style = document.createElement('style')
        style.setAttribute('data-kt-rewind-style', '')
        style.textContent = STYLES + '\n' + HANDOFF_STYLES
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

      function refillDraftWithRetry(rootCtx, sessionId, text) {
        var attempts = 0
        function tryOnce() {
          attempts += 1
          var res = refillDraft(rootCtx, sessionId, text)
          if (res.ok || attempts >= 15) {
            if (!res.ok) showToast('warn', '交接正文未能自动填入输入框，请从会话记录查看')
            return
          }
          setTimeout(tryOnce, 300)
        }
        tryOnce()
      }

      // --- 分隔条渲染器（conversation.chat.node keyed 'kt-rewind-marker'）。---
      function RewindMarkerNodeView(props) {
        var data = (props.node && props.node.data) || {}
        var range = isFiniteNumber(data.startSeq) && isFiniteNumber(data.endSeq)
          ? '原消息 #' + data.startSeq + '–#' + data.endSeq
          : undefined
        var t0 = typeof data.text === 'string' ? data.text : ''
        var label = t0.indexOf('本轮已重试') === 0 ? '已重试本轮回答' : t0.indexOf('已撤销压缩') === 0 ? '已撤销压缩' : t0.indexOf('此处的一轮对话') === 0 ? '已删除整轮对话' : t0.indexOf('此处的一条消息') === 0 ? '已删除一条消息' : '已回退到此处'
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
        var uiRanges = useMemo(function () { return computeEffectiveUiRanges(nodes, ranges) }, [nodes, ranges])
        var hiddenKeys = useMemo(function () { return computeHiddenNodeKeys(nodes, uiRanges) }, [nodes, uiRanges])
        var hiddenTurns = useMemo(
          function () { return computeFullyHiddenTurns(nodes, hiddenKeys, uiRanges) },
          [nodes, hiddenKeys, uiRanges],
        )
        var css = useMemo(function () { return buildHideCss(hiddenKeys, hiddenTurns) }, [hiddenKeys, hiddenTurns])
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
          createElement(ContextGuardBanner, { sessionId: sessionId }),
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
          desc: '删除本条消息所属整轮（对应用户提问 + 本轮全部 AI 回复、工具过程与报错卡片），后续轮次保留；内容先归档可撤销。',
          confirm: '确认删除整轮',
          danger: true,
        },
        'retry-turn': {
          title: '重试本轮回答',
          desc: '将移除这条用户消息及其后的模型回复、思考过程与工具调用记录（若其后还有其它对话轮次也会一并移除），并用原问题重新让模型回答。被移除内容会先归档，可撤销恢复。',
          confirm: '确认重试',
          danger: false,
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
        'retry-turn': ['M13.7 5.4A5.4 5.4 0 1 0 13.7 10.6', 'M14.2 2.4v3.4h-3.4'],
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
            if (action === 'retry-turn') return props.retryTurn(targetSeq)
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
            if (action === 'retry-turn') {
              showToast('ok', '已重试本轮回答，正在重新生成…')
              return
            }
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
          ? [['delete-turn', '删除整轮'], ['delete', '删除单条'], ['rewind', '回退到此']]
          : isLastUserMessage
            ? [['retry-turn', '重试本轮回答'], ['withdraw', '撤回重发'], ['delete-turn', '删除整轮'], ['delete', '删除单条'], ['rewind', '回退到此']]
            : [['retry-turn', '重试本轮回答'], ['delete-turn', '删除整轮'], ['delete', '删除单条'], ['rewind', '回退到此']]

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
        _startSessionWithDraft: null,
        openSession: function (id) { if (typeof runtime._openSession === 'function') return runtime._openSession(id) },
        startSessionWithDraft: function (prompt) {
          if (typeof runtime._startSessionWithDraft !== 'function') {
            showToast('warn', '当前宿主不支持直接新建对话，请手动新建对话后粘贴规则说明')
            return false
          }
          return runtime._startSessionWithDraft(prompt)
        },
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

      function waitForRuntimeCall(timeoutMs) {
        if (typeof runtime.call === 'function') return Promise.resolve(runtime.call)
        var limit = typeof timeoutMs === 'number' ? timeoutMs : 12000
        var started = Date.now()
        return new Promise(function (resolve, reject) {
          function tick() {
            if (typeof runtime.call === 'function') { resolve(runtime.call); return }
            if (Date.now() - started >= limit) { reject(new Error('远程服务尚未就绪，请稍后再试')); return }
            setTimeout(tick, 150)
          }
          setTimeout(tick, 150)
        })
      }

      function callTidy(method, args) {
        return waitForRuntimeCall(12000).then(function (fn) {
          return Promise.resolve().then(function () { return fn(method, args) })
        })
      }

      function contextGuardGetSnapshot(sessionId) {
        var payload = { op: 'contextGuardGet' }
        if (sessionId !== undefined && sessionId !== null && sessionId !== '') payload.sessionId = String(sessionId)
        return callTidy('tidyCall', [JSON.stringify(payload)]).then(function (raw) {
          return parseTidyInner(raw)
        }, function (caught) {
          return { ok: false, error: formatRemoteError(caught) }
        })
      }

      function contextGuardActionSnapshot(actionBody, sessionId) {
        var body = Object.assign({}, actionBody, { op: 'contextGuardAction' })
        if (sessionId !== undefined && sessionId !== null && sessionId !== '') body.sessionId = String(sessionId)
        return callTidy('tidyCall', [JSON.stringify(body)]).then(function (raw) {
          return parseTidyInner(raw)
        }, function (caught) {
          return { ok: false, error: formatRemoteError(caught) }
        })
      }

      /** 对话内轻量询问横幅：挂在 VisibilityHost（composer overlayAnchor）内，绝对定位于输入框上方。 */
      function ContextGuardBanner(props) {
        var sessionId = props.sessionId
        var dataPair = useState(null)
        var data = dataPair[0]
        var setData = dataPair[1]
        var dismissedPair = useState({})
        var dismissed = dismissedPair[0]
        var setDismissed = dismissedPair[1]
        var busyPair = useState(null)
        var busy = busyPair[0]
        var setBusy = busyPair[1]
        var errPair = useState(null)
        var err = errPair[0]
        var setErr = errPair[1]
        var dataSessionRef = useRef(null)
        var sessionRef = useRef(sessionId)
        sessionRef.current = sessionId
        var refreshGateRef = useRef(null)
        if (!refreshGateRef.current) refreshGateRef.current = createRequestGate()
        var actionGateRef = useRef(null)
        if (!actionGateRef.current) actionGateRef.current = createRequestGate()
        var busyRef = useRef(null)
        var rootRef = useRef(null)
        var posPair = useState(null)
        var bannerPos = posPair[0]
        var setBannerPos = posPair[1]

        useEffect(function () {
          function measure() {
            try {
              if (typeof document === 'undefined') return
              var host = document.querySelector('[data-composer-overlay]')
              if (!host) return
              var anchorTop = host.getBoundingClientRect().top
              var cardRect = host.parentElement ? host.parentElement.getBoundingClientRect() : host.getBoundingClientRect()
              var vh = window.innerHeight || 800
              var vw = window.innerWidth || 1200
              var rects = []
              var kids = typeof host.querySelectorAll === 'function' ? host.querySelectorAll('*') : []
              var limit = Math.min(kids.length, 600)
              for (var i = 0; i < limit; i++) {
                var kid = kids[i]
                if (!kid) continue
                if (rootRef.current && (kid === rootRef.current || (typeof kid.contains === 'function' && kid.contains(rootRef.current)))) continue
                var r = kid.getBoundingClientRect()
                if (r.height < 12 || r.width < 180) continue
                rects.push(r)
              }
              var bottomPx = computeOverlayStackBottom(anchorTop, rects, vh)
              var w = Math.min(680, Math.max(280, cardRect.width - 24))
              var left = cardRect.left + Math.max(12, (cardRect.width - w) / 2)
              if (left + w > vw - 8) left = Math.max(8, vw - w - 8)
              var next = { left: Math.round(left), width: Math.round(w), bottom: bottomPx }
              setBannerPos(function (prev) {
                return prev && prev.left === next.left && prev.width === next.width && prev.bottom === next.bottom ? prev : next
              })
            } catch { /* 测量失败沿用默认位置 */ }
          }
          measure()
          window.addEventListener('resize', measure)
          var t = setInterval(measure, 2500)
          return function () {
            window.removeEventListener('resize', measure)
            clearInterval(t)
          }
        }, [data, err, busy, dismissed])

        useEffect(function () {
          var cancelled = false
          var inFlight = false
          dataSessionRef.current = null
          refreshGateRef.current.invalidate()
          actionGateRef.current.invalidate()
          busyRef.current = null
          setData(null)
          setDismissed(readContextGuardClosed(sessionId))
          setErr(null)
          setBusy(null)
          function refresh() {
            if (cancelled || inFlight) return Promise.resolve()
            inFlight = true
            var reqSession = sessionId
            var token = refreshGateRef.current.next()
            return contextGuardGetSnapshot(reqSession).then(function (out) {
              inFlight = false
              if (cancelled || !contextGuardResponseCurrent(token, refreshGateRef.current, reqSession, sessionRef.current)) return
              if (out.ok && out.data && typeof out.data === 'object') {
                dataSessionRef.current = reqSession
                setData(out.data)
                setErr(null)
              }
            }, function () {
              inFlight = false
            })
          }
          void refresh()
          var timer = setInterval(refresh, 5000)
          function onFocus() { if (!cancelled) void refresh() }
          if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
            window.addEventListener('focus', onFocus)
          }
          return function () {
            cancelled = true
            clearInterval(timer)
            if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
              window.removeEventListener('focus', onFocus)
            }
          }
          }, [sessionId])

        useEffect(function () {
          if (!data || !Array.isArray(data.servers)) return
          if (dataSessionRef.current !== sessionId) return
          setDismissed(function (prev) {
            var next = contextGuardPruneDismissed(prev, data.servers)
            if (next !== prev) writeContextGuardClosed(sessionId, next)
            return next
          })
        }, [data, sessionId])

        function dismissStatus(serverName, status) {
          setDismissed(function (prev) {
            var next = contextGuardDismissStatus(prev, serverName, status)
            writeContextGuardClosed(sessionId, next)
            return next
          })
        }

        function runBannerAction(key, actionBody) {
          if (busyRef.current) return
          busyRef.current = key
          setBusy(key)
          setErr(null)
          var reqSession = sessionId
          var token = actionGateRef.current.next()
          void contextGuardActionSnapshot(actionBody, reqSession).then(function (out) {
            if (!contextGuardResponseCurrent(token, actionGateRef.current, reqSession, sessionRef.current)) return
            busyRef.current = null
            setBusy(null)
            if (out.ok && out.data && typeof out.data === 'object') {
              dataSessionRef.current = reqSession
              setData(out.data)
              setErr(null)
            } else {
              setErr(out.error || '操作失败，请稍后重试')
            }
          })
        }

        var items = contextGuardBannerItems(data, dismissed)
        var statusItems = contextGuardStatusItems(data, dismissed)
        var restartNotice = contextGuardRestartNotice(data, dismissed)
        var connectedAutoHideKey = contextGuardConnectedAutoHideKey(statusItems, dismissed)
        useEffect(function () {
          if (!connectedAutoHideKey) return undefined
          var timer = setTimeout(function () {
            var names = connectedAutoHideKey.split(',')
            setDismissed(function (prev) {
              var next = Object.assign({}, prev)
              names.forEach(function (name) { next[name + ':connected'] = true })
              writeContextGuardClosed(sessionId, next)
              return next
            })
          }, 5000)
          return function () { clearTimeout(timer) }
        }, [connectedAutoHideKey, sessionId])
        if (items.length === 0 && statusItems.length === 0 && !restartNotice && !err) return null

        function bannerRowStyle(isError) {
          return {
            background: 'var(--kt-r-bg-card, #232326)',
            border: '1px solid ' + (isError ? 'var(--kt-r-danger-border)' : 'var(--kt-r-border-strong)'),
            borderRadius: '11px',
            boxShadow: 'var(--kt-r-pop-shadow)',
            padding: '7px 12px',
            display: 'flex',
            flexDirection: 'row',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '8px',
            color: isError ? 'var(--kt-r-danger)' : 'var(--kt-r-text)',
            fontSize: '12px',
            lineHeight: '18px',
          }
        }

        var children = []
        if (restartNotice) {
          children.push(createElement('div', {
            key: 'restart-required',
            role: 'status',
            style: bannerRowStyle(false),
          },
            createElement('span', { style: { minWidth: 0 } }, restartNotice),
            createElement(KtBtn, {
              key: 'dismiss', size: 'sm', variant: 'ghost',
              onClick: function () {
                setDismissed(function (prev) {
                  var next = Object.assign({}, prev)
                  next.__restartRequired__ = true
                  writeContextGuardClosed(sessionId, next)
                  return next
                })
              },
            }, '关闭')))
        }
        if (err) {
          children.push(createElement('div', {
            key: 'err',
            role: 'alert',
            style: {
              padding: '8px 12px',
              borderRadius: '10px',
              background: 'var(--kt-r-bg-card, #232326)',
              border: '1px solid var(--kt-r-danger-border)',
              color: 'var(--kt-r-danger)',
              fontSize: '12px',
              lineHeight: '18px',
              boxShadow: 'var(--kt-r-pop-shadow)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '8px',
            },
          },
            createElement('span', { style: { minWidth: 0 } }, err),
            createElement(KtBtn, {
              size: 'sm', variant: 'ghost',
              onClick: function () { setErr(null) },
            }, '知道了')))
        }
        items.forEach(function (s) {
          var isAuto = s.mode === 'auto'
          var title = s.displayName || s.serverName
          var text = isAuto
            ? title + ' 已改为按需加载：平时完全不连接，用到才挂进当前对话（省约 ' + formatTokenCount(s.estimatedTokens) + '）。正常吗？'
            : '全局挂载的 ' + title + '（' + (Number(s.toolCount) || 0) + ' 工具，约 ' + formatTokenCount(s.estimatedTokens) + '）挂在当前对话。这个配置正常吗？'
          var buttons = isAuto
            ? [
                createElement(KtBtn, {
                  key: 'ack', size: 'sm', variant: 'primary', disabled: busy !== null,
                  onClick: function () { runBannerAction(s.serverName + ':ack', { action: 'acknowledge', server: s.serverName }) },
                }, '正常，保持按需'),
                createElement(KtBtn, {
                  key: 'keep', size: 'sm', variant: 'outline', disabled: busy !== null,
                  onClick: function () { runBannerAction(s.serverName + ':keep', { action: 'setMode', server: s.serverName, mode: 'keep' }) },
                }, '恢复全局'),
              ]
            : [
                createElement(KtBtn, {
                  key: 'auto', size: 'sm', variant: 'primary', disabled: busy !== null,
                  onClick: function () { runBannerAction(s.serverName + ':auto', { action: 'setMode', server: s.serverName, mode: 'auto' }) },
                }, '改为按需加载'),
                createElement(KtBtn, {
                  key: 'keep', size: 'sm', variant: 'outline', disabled: busy !== null,
                  onClick: function () { runBannerAction(s.serverName + ':keep', { action: 'setMode', server: s.serverName, mode: 'keep' }) },
                }, '保持全局'),
                createElement(KtBtn, {
                  key: 'dismiss', size: 'sm', variant: 'ghost', disabled: busy !== null,
                  onClick: function () {
                    setDismissed(function (prev) { var next = Object.assign({}, prev); next[s.serverName] = true; return next })
                  },
                }, '忽略'),
              ]
          children.push(createElement('div', {
            key: s.serverName,
            'data-kt-cg-server': s.serverName,
            style: bannerRowStyle(false),
          },
            createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '7px', flex: '1 1 260px', minWidth: 0 } },
              createElement('span', { style: { color: 'var(--kt-r-accent-text)', display: 'inline-flex', flex: 'none' }, 'aria-hidden': 'true' }, ktIcon('shield', 14)),
              createElement('span', { style: { minWidth: 0 } }, text)),
            createElement('div', { style: { display: 'flex', flex: 'none', alignItems: 'center', gap: '6px' } }, buttons)))
        })
        statusItems.forEach(function (s) {
          var title = s.displayName || s.serverName
          var status = s.mountedStatus
          var text = ''
          var buttons = []
          var actions = contextGuardStatusActions(status)
          if (status === 'loading') {
            text = '正在连接 ' + title + ' 工具…'
          } else if (status === 'connected') {
            text = title + ' 工具已挂载到当前对话（' + (Number(s.toolCount) || 0) + ' 个，未用其他对话不受影响）'
          } else {
            text = title + ' 按需挂载失败：' + (s.mountError || '连接失败')
          }
          if (actions.indexOf('unload') !== -1) {
            buttons.push(createElement(KtBtn, {
              key: 'unload', size: 'sm', variant: 'outline', disabled: busy !== null,
              onClick: function () {
                runBannerAction(s.serverName + ':unload', { action: 'enableForSession', server: s.serverName, sessionId: sessionId, enabled: false })
              },
            }, '断开并卸载'))
          }
          if (actions.indexOf('retry') !== -1) {
            buttons.push(createElement(KtBtn, {
              key: 'retry', size: 'sm', variant: 'outline', disabled: busy !== null,
              onClick: function () {
                setDismissed(function (prev) {
                  if (!prev[s.serverName + ':error']) return prev
                  var next = Object.assign({}, prev)
                  delete next[s.serverName + ':error']
                  return next
                })
                runBannerAction(s.serverName + ':retry', { action: 'enableForSession', server: s.serverName, sessionId: sessionId, enabled: true })
              },
            }, '重试挂载'))
          }
          if (actions.indexOf('dismiss') !== -1) {
            buttons.push(createElement(KtBtn, {
              key: 'dismiss', size: 'sm', variant: 'ghost',
              onClick: function () { dismissStatus(s.serverName, status) },
            }, status === 'error' ? '忽略' : '关闭'))
          }
          children.push(createElement('div', {
            key: 'status:' + s.serverName,
            'data-kt-cg-status': status,
            'data-kt-cg-server': s.serverName,
            role: status === 'error' ? 'alert' : 'status',
            style: bannerRowStyle(status === 'error'),
          },
            createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '7px', flex: '1 1 260px', minWidth: 0 } },
              status === 'loading'
                ? createElement('span', { style: { display: 'inline-flex', flex: 'none' } }, ktSpin())
                : createElement('span', { style: { color: status === 'error' ? 'var(--kt-r-danger)' : 'var(--kt-r-accent-text)', display: 'inline-flex', flex: 'none' }, 'aria-hidden': 'true' }, ktIcon(status === 'error' ? 'alert' : 'shield', 14)),
              createElement('span', { style: { minWidth: 0 } }, text)),
            buttons.length > 0
              ? createElement('div', { style: { display: 'flex', flex: 'none', alignItems: 'center', gap: '6px' } }, buttons)
              : null))
        })

        var outer = createElement('div', {
          ref: rootRef,
          className: 'kt-rewind-cg-banner',
          'data-kt-cg-banner': '',
          style: {
            position: 'fixed',
            bottom: (bannerPos ? bannerPos.bottom : 120) + 'px',
            left: bannerPos ? bannerPos.left + 'px' : 'auto',
            right: bannerPos ? 'auto' : '0',
            width: bannerPos ? bannerPos.width + 'px' : '680px',
            maxWidth: 'calc(100vw - 24px)',
            zIndex: 45,
            display: 'flex',
            flexDirection: 'column',
            gap: '8px',
          },
        }, children)
        return createPortal && typeof document !== 'undefined' && document.body ? createPortal(outer, document.body) : outer
      }

      // --- 底部 dock「工具现状」胶囊控制器：查看本会话工具/MCP，收回误放行的 MCP。 ---
      function toolStatusCallOp(body, sessionId) {
        const op = Object.assign({}, body)
        if (sessionId !== undefined && sessionId !== null && sessionId !== '') op.sessionId = String(sessionId)
        return callTidy('tidyCall', [JSON.stringify(op)]).then(function (raw) {
          return parseTidyInner(raw)
        }, function (caught) {
          return { ok: false, error: formatRemoteError(caught) }
        })
      }

      function ToolStatusPill(props) {
        const sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''
        const [open, setOpen] = useState(false)
        const [data, setData] = useState(null)
        const [busyKey, setBusyKey] = useState(null)
        const [err, setErr] = useState(null)
        const [pos, setPos] = useState(null)
        const [tab, setTab] = useState('mcp')
        const [toolQuery, setToolQuery] = useState('')
        const btnRef = useRef(null)
        const panelRef = useRef(null)
        const inflightRef = useRef(false)
        const sessionRef = useRef(sessionId)
        sessionRef.current = sessionId

        useEffect(function () {
          let cancelled = false
          let timer = null
          function scheduleNext() {
            if (cancelled) return
            timer = setTimeout(refresh, open ? 3500 : 8000)
          }
          function refresh() {
            if (cancelled || inflightRef.current) { scheduleNext(); return }
            inflightRef.current = true
            const reqSid = sessionId
            toolStatusCallOp({ op: 'toolStatusGet' }, reqSid).then(function (out) {
              inflightRef.current = false
              if (cancelled || reqSid !== sessionRef.current) return
              if (out.ok && out.data) setData(out.data)
              scheduleNext()
            }, function () {
              inflightRef.current = false
              scheduleNext()
            })
          }
          refresh()
          return function () {
            cancelled = true
            if (timer) clearTimeout(timer)
          }
        }, [sessionId, open])

        useEffect(function () {
          if (!open) return undefined
          function onDocDown(ev) {
            const t = ev.target
            if (btnRef.current && typeof btnRef.current.contains === 'function' && btnRef.current.contains(t)) return
            if (panelRef.current && typeof panelRef.current.contains === 'function' && panelRef.current.contains(t)) return
            setOpen(false)
          }
          function onKeyDown(ev) { if (ev.key === 'Escape') setOpen(false) }
          document.addEventListener('mousedown', onDocDown)
          document.addEventListener('keydown', onKeyDown)
          return function () {
            document.removeEventListener('mousedown', onDocDown)
            document.removeEventListener('keydown', onKeyDown)
          }
        }, [open])

        function runToolAction(toolName, enabled) {
          if (busyKey) return
          const key = 'tool:' + toolName
          setBusyKey(key)
          setErr(null)
          toolStatusCallOp({ op: 'toolStatusSetTool', tool: toolName, enabled: enabled }, sessionId).then(function (out) {
            setBusyKey(null)
            if (out.ok && out.data) { setData(out.data); setErr(null) }
            else setErr(out.error || '操作失败，请稍后重试')
          })
        }

        function toggleOpen() {
          if (open) { setOpen(false); return }
          try {
            const r = btnRef.current.getBoundingClientRect()
            const vw = typeof window !== 'undefined' ? window.innerWidth : 1200
            const vh = typeof window !== 'undefined' ? window.innerHeight : 800
            const left = Math.max(12, Math.min(r.left, vw - 412))
            setPos({ left: left, bottom: Math.max(60, vh - r.top + 6) })
          } catch { setPos({ left: 12, bottom: 80 }) }
          setOpen(true)
          setErr(null)
          toolStatusCallOp({ op: 'toolStatusGet' }, sessionId).then(function (out) {
            if (out.ok && out.data) setData(out.data)
          })
        }

        function runAction(serverName, enabled) {
          if (busyKey) return
          const key = serverName + ':' + enabled
          setBusyKey(key)
          setErr(null)
          toolStatusCallOp({ op: 'toolStatusSetServer', server: serverName, enabled: enabled }, sessionId).then(function (out) {
            setBusyKey(null)
            if (out.ok && out.data) { setData(out.data); setErr(null) }
            else setErr(out.error || '操作失败，请稍后重试')
          })
        }

        // 正常态不占 dock 行（这一行归 ContextMeter），面板打开期间保持渲染。
        if (!open && !toolStatusPillVisible(data)) return null
        try {
          const info = toolStatusPillInfo(data)
          const dotColor = info.dotKind === 'error' ? 'var(--kt-r-danger, #d64545)' : info.dotKind === 'active' ? 'var(--kt-r-accent, #4c7ef3)' : 'var(--dsw-alias-label-quaternary, #9aa0a6)'
          const pillButton = createElement('button', {
            ref: btnRef,
            type: 'button',
            className: 'kt-tool-status-pill',
            'data-kt-tool-status': '',
            'aria-haspopup': 'dialog',
            'aria-expanded': open,
            'aria-label': info.title,
            title: info.title,
            onClick: toggleOpen,
            style: {
              // 固定单行 22px：与 DSH InputBar.module.css 给 dock 预留的读数行同高，
              // 出现异常时也不改变 composer 高度。
              boxSizing: 'border-box',
              height: '22px',
              lineHeight: '22px',
              borderRadius: 'var(--dsw-radius-sm, 6px)',
              color: 'var(--dsw-alias-label-tertiary, #8a8f98)',
              font: 'inherit',
              fontVariantNumeric: 'tabular-nums',
              whiteSpace: 'nowrap',
              background: open ? 'var(--dsw-alias-bg-hover, rgba(127,127,127,0.12))' : 'transparent',
              border: 'none',
              alignItems: 'center',
              gap: '5px',
              padding: '0 8px',
              display: 'inline-flex',
              cursor: 'pointer',
            },
          },
            createElement('span', { style: { display: 'inline-flex', alignItems: 'center' } }, ktIcon('sliders', 13)),
            createElement('span', null, info.label),
            createElement('span', { 'aria-hidden': 'true', style: { width: '6px', height: '6px', borderRadius: '50%', background: dotColor, display: 'inline-block', flex: 'none' } }),
          )

          if (!open || !pos) return pillButton

          const toneColor = function (tone) {
            if (tone === 'ok') return 'var(--kt-r-accent, #3aa76d)'
            if (tone === 'warn') return 'var(--kt-r-warn, #c98a1a)'
            if (tone === 'danger') return 'var(--kt-r-danger, #d64545)'
            return 'var(--dsw-alias-label-tertiary, #8a8f98)'
          }

          const rows = data && Array.isArray(data.servers) ? data.servers : []
          const listNodes = []
          rows.forEach(function (row) {
            const st = toolServerStatusText(row)
            const modeLabel = row.mode === 'auto' ? '按需' : row.mode === 'keep' ? '全局' : row.mode === 'ask' ? '确认' : row.mode === 'external' ? '外部' : ''
            const countText = row.activeForSession
              ? '可用 ' + (row.toolCount || 0) + ' / 共 ' + (row.knownToolCount || row.toolCount || 0) + ' 个工具'
              : (row.knownToolCount > 0 ? '共 ' + row.knownToolCount + ' 个工具' : '工具清单未加载')
            const meta = countText + (modeLabel ? ' · ' + modeLabel : '')
            const actions = []
            if (row.activeForSession || row.mountedStatus === 'mounting') {
              actions.push(createElement(KtBtn, {
                key: 'off', size: 'sm', variant: 'outline', disabled: busyKey !== null,
                title: '从当前对话收回该 MCP 的工具（可随时恢复）',
                onClick: function () { runAction(row.serverName, false) },
              }, busyKey === row.serverName + ':false' ? '处理中…' : '收回'))
            } else {
              actions.push(createElement(KtBtn, {
                key: 'on', size: 'sm', variant: 'ghost', disabled: busyKey !== null,
                title: '为当前对话开启该 MCP',
                onClick: function () { runAction(row.serverName, true) },
              }, busyKey === row.serverName + ':true' ? '处理中…' : '开启'))
            }
            listNodes.push(createElement('div', {
              key: row.serverName,
              'data-kt-tool-server': row.serverName,
              style: {
                display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px',
                padding: '8px 0', borderBottom: '1px solid var(--kt-r-border, rgba(127,127,127,0.16))',
              },
            },
              createElement('div', { style: { minWidth: 0, flex: '1 1 auto' } },
                createElement('div', { style: { fontWeight: 500, color: 'var(--kt-r-text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                  row.displayName || row.serverName,
                  row.displayName && row.displayName !== row.serverName
                    ? createElement('span', { style: { fontWeight: 400, color: 'var(--dsw-alias-label-tertiary, #8a8f98)', marginLeft: '6px', fontSize: '11px' } }, row.serverName)
                    : null),
                createElement('div', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-tertiary, #8a8f98)', marginTop: '2px' } }, meta),
                row.mountError
                  ? createElement('div', { style: { fontSize: '11px', color: 'var(--kt-r-danger, #d64545)', marginTop: '2px', wordBreak: 'break-all' } }, String(row.mountError).slice(0, 160))
                  : null),
              createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flex: 'none' } },
                createElement('span', { style: { fontSize: '11px', color: toneColor(st.tone) } }, st.text),
                actions)))
          })

          const panel = createElement('div', {
            ref: panelRef,
            role: 'dialog',
            'aria-label': '对话工具现状',
            'data-kt-tool-status-panel': '',
            style: {
              position: 'fixed', left: pos.left + 'px', bottom: pos.bottom + 'px', width: '400px', maxWidth: 'calc(100vw - 24px)',
              maxHeight: 'min(520px, calc(100vh - 120px))', display: 'flex', flexDirection: 'column', zIndex: 1200,
              background: 'var(--kt-r-bg-card, #232326)', border: '1px solid var(--kt-r-border-strong, rgba(127,127,127,0.3))',
              borderRadius: '12px', boxShadow: 'var(--kt-r-pop-shadow, 0 10px 30px rgba(0,0,0,0.25))',
              padding: '12px', color: 'var(--kt-r-text)', fontSize: '12px', lineHeight: '18px',
            },
          },
            createElement('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between' } },
              createElement('span', { style: { fontWeight: 600 } }, '对话工具现状'),
              createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '4px' } },
                createElement('button', {
                  type: 'button', 'aria-label': '刷新工具状态', title: '刷新', onClick: function () {
                    toolStatusCallOp({ op: 'toolStatusGet' }, sessionId).then(function (out) { if (out.ok && out.data) setData(out.data) })
                  },
                  style: { border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', padding: '3px 5px', borderRadius: '5px', display: 'inline-flex' },
                }, ktIcon('refresh', 13)),
                createElement('button', {
                  type: 'button', 'aria-label': '关闭工具现状面板', onClick: function () { setOpen(false) },
                  style: { border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', padding: '3px 5px', borderRadius: '5px', fontSize: '14px', lineHeight: '14px' },
                }, '×'))),
            createElement('div', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-tertiary, #8a8f98)', marginTop: '2px' } },
              data
                ? ('可见工具 ' + data.totalTools + ' 个 · MCP 可用 ' + data.mcpActiveCount + '/' + data.mcpTotalCount + ' 个 · 收回只影响当前对话')
                : '正在读取工具状态…'),
            err
              ? createElement('div', { role: 'alert', style: { marginTop: '8px', padding: '6px 8px', borderRadius: '7px', background: 'var(--kt-r-danger-bg, rgba(214,69,69,0.12))', color: 'var(--kt-r-danger, #d64545)', fontSize: '11px', display: 'flex', justifyContent: 'space-between', gap: '8px' } },
                  createElement('span', null, err),
                  createElement('button', { type: 'button', onClick: function () { setErr(null) }, style: { border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', fontSize: '11px' } }, '知道了'))
              : null,
            createElement('div', {
              role: 'tablist', 'aria-label': '工具现状分类',
              style: { display: 'flex', gap: '4px', marginTop: '10px', padding: '2px', borderRadius: '8px', background: 'var(--kt-r-bg-well, rgba(127,127,127,0.1))' },
            },
              [['mcp', 'MCP' + (data ? ' (' + (data.mcpTotalCount || 0) + ')' : '')], ['tools', '工具' + (data ? ' (' + (data.nonMcpToolCount || 0) + ')' : '')]].map(function (pair) {
                const activeTab = tab === pair[0]
                return createElement('button', {
                  key: pair[0], type: 'button', role: 'tab', 'aria-selected': activeTab,
                  onClick: function () { setTab(pair[0]) },
                  style: {
                    flex: '1 1 0', border: 'none', cursor: 'pointer', padding: '4px 8px', borderRadius: '6px', fontSize: '12px', fontWeight: activeTab ? 600 : 400,
                    background: activeTab ? 'var(--kt-r-bg-card, #232326)' : 'transparent',
                    color: activeTab ? 'var(--kt-r-text)' : 'var(--dsw-alias-label-tertiary, #8a8f98)',
                    boxShadow: activeTab ? '0 1px 3px rgba(0,0,0,0.2)' : 'none',
                  },
                }, pair[1])
              })),
            tab === 'mcp'
              ? createElement('div', { style: { overflowY: 'auto', marginTop: '6px' } },
                  rows.length === 0 ? createElement('div', { style: { color: 'var(--dsw-alias-label-tertiary, #8a8f98)', padding: '14px 0', textAlign: 'center' } }, data ? '当前配置中没有 MCP 服务器' : '加载中…') : listNodes)
              : createElement('div', { style: { display: 'flex', flexDirection: 'column', marginTop: '8px', minHeight: 0 } },
                  createElement('input', {
                    type: 'text', value: toolQuery, placeholder: '搜索工具名或描述', 'aria-label': '搜索工具',
                    onChange: function (ev) { setToolQuery(ev.target.value) },
                    style: {
                      boxSizing: 'border-box', width: '100%', padding: '5px 8px', fontSize: '12px', borderRadius: '7px',
                      border: '1px solid var(--kt-r-border-strong, rgba(127,127,127,0.3))', background: 'var(--kt-r-bg-well, rgba(127,127,127,0.08))',
                      color: 'var(--kt-r-text)', outline: 'none',
                    },
                  }),
                  createElement('div', { style: { overflowY: 'auto', marginTop: '4px' } },
                    (function () {
                      const allTools = data && Array.isArray(data.tools) ? data.tools : []
                      const filtered = filterToolList(allTools, toolQuery)
                      if (filtered.length === 0) {
                        return createElement('div', { style: { color: 'var(--dsw-alias-label-tertiary, #8a8f98)', padding: '14px 0', textAlign: 'center' } }, data ? (allTools.length === 0 ? '未获取到工具列表' : '没有匹配的工具') : '加载中…')
                      }
                      return filtered.map(function (item) {
                        const itemKey = 'tool:' + item.name
                        return createElement('div', {
                          key: item.name,
                          'data-kt-tool-item': item.name,
                          style: {
                            display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px',
                            padding: '7px 0', borderBottom: '1px solid var(--kt-r-border, rgba(127,127,127,0.14))',
                          },
                        },
                          createElement('div', { style: { minWidth: 0, flex: '1 1 auto' } },
                            createElement('div', { style: { fontWeight: 500, fontSize: '12px', color: item.enabled ? 'var(--kt-r-text)' : 'var(--dsw-alias-label-tertiary, #8a8f98)' } }, item.name),
                            item.description ? createElement('div', {
                              style: { fontSize: '11px', color: 'var(--dsw-alias-label-tertiary, #8a8f98)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '255px' },
                              title: item.description,
                            }, item.description) : null),
                          createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flex: 'none' } },
                            createElement('span', { style: { fontSize: '11px', color: item.enabled ? toneColor('ok') : toneColor('muted') } }, item.enabled ? '可用' : '已禁用'),
                            createElement(KtBtn, {
                              size: 'sm', variant: item.enabled ? 'outline' : 'ghost', disabled: busyKey !== null,
                              title: item.enabled ? '仅在本会话禁用该工具（可随时恢复）' : '恢复本会话使用此工具',
                              onClick: function () { runToolAction(item.name, !item.enabled) },
                            }, busyKey === itemKey ? '…' : (item.enabled ? '禁用' : '启用'))))
                      })
                    })())))

          return createElement('span', { style: { display: 'contents' } },
            pillButton,
            createPortal && typeof document !== 'undefined' && document.body ? createPortal(panel, document.body) : panel)
        } catch (error) {
          // 渲染异常时宁可不渲染：别把 DSH 的 dock 行（含上下文环形表）一起拖垮。
          try { console.warn('[kt-rewind] tool status pill render failed:', error) } catch { /* noop */ }
          return null
        }
      }

      // --- 自定义下拉选择器（select-only combobox + portal 浮层，不被弹窗滚动区裁切）。---
      function KtSelect(props) {
        var groups = Array.isArray(props.groups) ? props.groups : []
        var flatItems = []
        groups.forEach(function (g) {
          (Array.isArray(g.items) ? g.items : []).forEach(function (item) { flatItems.push(item) })
        })
        var selected = null
        for (var i = 0; i < flatItems.length; i++) {
          if (flatItems[i] && flatItems[i].value === props.value) { selected = flatItems[i]; break }
        }
        var openPair = useState(false)
        var open = openPair[0]
        var setOpen = openPair[1]
        var hlPair = useState(0)
        var highlight = hlPair[0]
        var setHighlight = hlPair[1]
        var posPair = useState(null)
        var pos = posPair[0]
        var setPos = posPair[1]
        var btnRef = useRef(null)
        var menuRef = useRef(null)
        var listId = props.listId || 'kt-h-select-list'
        var disabled = props.disabled === true

        function closeMenu(focusBack) {
          setOpen(false)
          setPos(null)
          if (focusBack && btnRef.current && typeof btnRef.current.focus === 'function') btnRef.current.focus()
        }

        function computePos(menuHeight) {
          var btn = btnRef.current
          if (!btn || typeof btn.getBoundingClientRect !== 'function') return null
          var rect = btn.getBoundingClientRect()
          var estH = menuHeight || 240
          var spaceBelow = window.innerHeight - rect.bottom - 12
          var spaceAbove = rect.top - 12
          var openUp = spaceBelow < Math.min(estH, 240) && spaceAbove > spaceBelow
          var maxH = Math.max(120, Math.min(300, openUp ? spaceAbove - 6 : spaceBelow - 6))
          var top = openUp ? Math.max(12, rect.top - Math.min(estH, maxH) - 6) : rect.bottom + 6
          return { top: top, left: rect.left, width: rect.width, maxH: maxH, openUp: openUp }
        }

        function openMenu() {
          if (disabled) return
          var selIdx = 0
          flatItems.forEach(function (it, idx) { if (it && it.value === props.value) selIdx = idx })
          setHighlight(selIdx)
          setPos(computePos(240))
          setOpen(true)
        }

        // 菜单渲染后按真实高度修正上下翻转位置
        useLayoutEffect(function () {
          if (!open || !menuRef.current) return
          var mh = menuRef.current.offsetHeight
          var next = computePos(mh)
          if (next) setPos(function (cur) {
            if (cur && Math.abs(cur.top - next.top) < 1 && cur.openUp === next.openUp && cur.maxH === next.maxH) return cur
            return next
          })
        }, [open])

        // 点击外部、滚动或缩放时收起
        useEffect(function () {
          if (!open) return undefined
          function onPointerDown(event) {
            var target = event.target
            var insideBtn = btnRef.current && btnRef.current.contains && btnRef.current.contains(target)
            var insideMenu = menuRef.current && menuRef.current.contains && menuRef.current.contains(target)
            if (!insideBtn && !insideMenu) setOpen(false)
          }
          function onScroll(event) {
            var target = event && event.target
            if (target && menuRef.current && target === menuRef.current) return
            setOpen(false)
          }
          function onResize() { setOpen(false) }
          document.addEventListener('pointerdown', onPointerDown, true)
          window.addEventListener('scroll', onScroll, true)
          window.addEventListener('resize', onResize)
          return function () {
            document.removeEventListener('pointerdown', onPointerDown, true)
            window.removeEventListener('scroll', onScroll, true)
            window.removeEventListener('resize', onResize)
          }
        }, [open])

        // Escape 关闭下拉时拦截事件，避免连带关闭底层弹窗
        useEffect(function () {
          if (!open) return undefined
          function onKeyCapture(event) {
            if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              setOpen(false)
              if (btnRef.current && btnRef.current.focus) btnRef.current.focus()
            }
          }
          document.addEventListener('keydown', onKeyCapture, true)
          return function () { document.removeEventListener('keydown', onKeyCapture, true) }
        }, [open])

        // 高亮项滚动可见
        useEffect(function () {
          if (!open || !menuRef.current) return
          var node = menuRef.current.querySelector('[data-hl="true"]')
          if (node && typeof node.scrollIntoView === 'function') node.scrollIntoView({ block: 'nearest' })
        }, [open, highlight])

        function chooseItem(item) {
          if (!item || item.disabled) return
          props.onSelect(item.value)
          closeMenu(true)
        }

        function onTriggerKeyDown(event) {
          if (!event) return
          var key = event.key
          if (key === 'ArrowDown' || key === 'ArrowUp') {
            event.preventDefault()
            event.stopPropagation()
            if (!open) { openMenu(); return }
            if (flatItems.length === 0) return
            var dir = key === 'ArrowDown' ? 1 : -1
            var next = highlight
            for (var step = 0; step < flatItems.length; step++) {
              next = (next + dir + flatItems.length) % flatItems.length
              if (flatItems[next] && !flatItems[next].disabled) break
            }
            setHighlight(next)
            return
          }
          if (key === 'Home' || key === 'End') {
            if (!open) return
            event.preventDefault()
            event.stopPropagation()
            var idx = key === 'Home' ? 0 : flatItems.length - 1
            while (idx >= 0 && idx < flatItems.length && flatItems[idx] && flatItems[idx].disabled) idx += key === 'Home' ? 1 : -1
            if (idx >= 0 && idx < flatItems.length) setHighlight(idx)
            return
          }
          if (key === 'Enter' || key === ' ') {
            event.preventDefault()
            event.stopPropagation()
            if (!open) { openMenu(); return }
            chooseItem(flatItems[highlight])
            return
          }
          if (key === 'Escape' && open) {
            event.preventDefault()
            event.stopPropagation()
            closeMenu(false)
          }
        }

        var hlValue = flatItems[highlight] && !flatItems[highlight].disabled ? flatItems[highlight].value : (props.value || '')
        var btnAttrs = {
          ref: btnRef,
          type: 'button',
          role: 'combobox',
          className: 'kt-h-select-btn',
          'aria-haspopup': 'listbox',
          'aria-expanded': open ? 'true' : 'false',
          'aria-controls': listId,
          'aria-label': props.ariaLabel,
          disabled: disabled,
          onClick: function () { if (open) closeMenu(false); else openMenu() },
          onKeyDown: onTriggerKeyDown,
        }
        if (open && hlValue) btnAttrs['aria-activedescendant'] = optionDomId(listId, hlValue)
        if (props.inputId) btnAttrs.id = props.inputId
        if (props.dataAttr) btnAttrs[props.dataAttr] = ''

        var children = [
          createElement('button', btnAttrs,
            createElement('span', { className: 'kt-h-select-main' }, selected ? selected.label : (props.placeholder || '请选择…')),
            createElement('span', { className: 'kt-h-select-right' },
              selected && selected.sub ? createElement('span', { className: 'kt-h-select-sub', title: selected.sub }, selected.sub) : null,
              selected && selected.badge ? createElement('span', { className: 'kt-r-badge kt-r-badge-accent', style: { fontSize: '10px', minHeight: '18px' } }, selected.badge) : null,
              createElement('span', { className: 'kt-h-chev' + (open ? ' is-open' : ''), 'aria-hidden': 'true' }, ktIcon('chevronDown', 14)))),
        ]

        if (open && pos) {
          var cursorIdx = -1
          var listChildren = []
          groups.forEach(function (group) {
            var items = Array.isArray(group.items) ? group.items : []
            if (group.label) listChildren.push(createElement('li', { key: 'g-' + group.id, className: 'kt-h-menu-group', role: 'presentation' }, group.label))
            items.forEach(function (item) {
              cursorIdx += 1
              var idx = cursorIdx
              var isSel = item.value === props.value
              var isHl = idx === highlight || (flatItems[highlight] && flatItems[highlight].value === item.value)
              var optProps = {
                key: 'o-' + idx + '-' + String(item.value),
                id: optionDomId(listId, item.value),
                role: 'option',
                className: 'kt-h-opt',
                'aria-selected': isSel ? 'true' : 'false',
                'aria-disabled': item.disabled ? 'true' : undefined,
                'data-selected': isSel ? 'true' : 'false',
                'data-active': isHl ? 'true' : 'false',
                'data-kt-rewind-option': String(item.value),
                style: item.disabled ? { opacity: 0.45, cursor: 'default' } : undefined,
                onMouseEnter: function () { if (!item.disabled) setHighlight(idx) },
                onClick: function () { chooseItem(item) },
              }
              listChildren.push(createElement('li', optProps,
                createElement('span', { className: 'kt-h-opt-text' },
                  createElement('span', { className: 'kt-h-opt-label' }, item.label),
                  item.sub ? createElement('span', { className: 'kt-h-opt-sub' }, item.sub) : null),
                createElement('span', { className: 'kt-h-opt-right' },
                  item.badge ? createElement('span', { className: 'kt-r-badge kt-r-badge-accent' }, item.badge) : null,
                  isSel ? createElement('span', { className: 'kt-h-opt-check', 'aria-hidden': 'true' }, ktIcon('check', 14)) : null)))
            })
          })
          var menuStyle = { top: pos.top + 'px', left: pos.left + 'px', width: pos.width + 'px', maxHeight: pos.maxH + 'px', transformOrigin: pos.openUp ? 'left bottom' : 'left top', '--kt-h-menu-shift': pos.openUp ? '6px' : '-6px' }
          var menuNode = createElement('div', {
            ref: menuRef,
            className: 'kt-h-menu',
            style: menuStyle,
            role: 'presentation',
          }, createElement('ul', { role: 'listbox', id: listId, 'aria-label': props.ariaLabel, className: 'kt-h-list' }, listChildren))
          children.push(createPortal ? createPortal(menuNode, document.body) : menuNode)
        }

        return createElement('div', { className: 'kt-h-select-wrap' }, children)
      }

      function optionDomId(listId, value) {
        return listId + '-opt-' + String(value).replace(/[^a-zA-Z0-9_-]/g, '_')
      }

      // --- 弹框：交接为新对话（Flexoki Ink & Copper 重构版）---
      function HandoffDialog(props) {
        var state = props.state || {}
        var focusPair = useState('')
        var focus = focusPair[0]
        var setFocus = focusPair[1]
        var pendingPair = useState(false)
        var pending = pendingPair[0]
        var setPending = pendingPair[1]
        var closingPair = useState(false)
        var closing = closingPair[0]
        var setClosing = closingPair[1]
        var errorPair = useState(null)
        var error = errorPair[0]
        var setError = errorPair[1]
        var optionsPair = useState(null)
        var options = optionsPair[0]
        var setOptions = optionsPair[1]
        var optionsRef = useRef(null)
        var optionsPromiseRef = useRef(null)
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
        var imagesPair = useState([])
        var images = imagesPair[0]
        var setImages = imagesPair[1]
        var autoSendPair = useState(function () { try { return localStorage.getItem('kt-rewind:handoff-auto-send') !== '0' } catch { return true } })
        var autoSendFirst = autoSendPair[0]
        var setAutoSendFirst = autoSendPair[1]
        var draftStatusPair = useState('idle')
        var draftStatus = draftStatusPair[0]
        var setDraftStatus = draftStatusPair[1]
        var dragPair = useState(false)
        var dragActive = dragPair[0]
        var setDragActive = dragPair[1]
        var readingPair = useState(false)
        var readingImages = readingPair[0]
        var setReadingImages = readingPair[1]
        var fileInputRef = useRef(null)
        var imagesRef = useRef([])
        var closeTimerRef = useRef(null)
        var focusRef = useRef(null)
        var selRef = useRef(null)
        imagesRef.current = images

        function cleanImageFileName(raw, index) {
          var text = String(raw || '')
          var kept = []
          for (var ci = 0; ci < text.length; ci++) {
            var code = text.charCodeAt(ci)
            if (code > 31 && (code < 127 || code > 159)) kept.push(text[ci])
          }
          var name = kept.join('').trim()
          if (name.length > 80) {
            var dot = name.lastIndexOf('.')
            var ext = dot > 0 ? name.slice(dot) : ''
            if (ext.length < 20) name = name.slice(0, 80 - ext.length) + ext
            else name = name.slice(0, 80)
          }
          return name || ('image-' + (index || 1))
        }

        function imageMediaTypeOf(file) {
          var direct = normalizeHandoffImageType(file && file.type)
          if (direct) return direct
          var name = String((file && file.name) || '').toLowerCase()
          if (/\.png$/i.test(name)) return 'image/png'
          if (/\.jpe?g$/i.test(name)) return 'image/jpeg'
          if (/\.webp$/i.test(name)) return 'image/webp'
          if (/\.gif$/i.test(name)) return 'image/gif'
          return null
        }

        function readFileDataUrl(file) {
          return new Promise(function (resolve, reject) {
            var reader = new FileReader()
            reader.onload = function () { resolve(String(reader.result || '')) }
            reader.onerror = function () { reject(new Error('读取图片失败：' + (file.name || ''))) }
            reader.readAsDataURL(file)
          })
        }

        function dataUrlBase64(dataUrl) {
          var comma = dataUrl.indexOf(',')
          return comma === -1 ? dataUrl : dataUrl.slice(comma + 1)
        }

        function loadImageElement(src) {
          return new Promise(function (resolve, reject) {
            var img = new Image()
            img.onload = function () { resolve(img) }
            img.onerror = function () { reject(new Error('图片解码失败')) }
            img.src = src
          })
        }

        function loadDecodedImage(file, dataUrl) {
          if (typeof createImageBitmap === 'function') {
            return createImageBitmap(file).then(function (bmp) {
              return { el: bmp, width: bmp.width, height: bmp.height, close: function () { if (bmp.close) bmp.close() } }
            }, function () {
              return loadImageElement(dataUrl).then(function (img) {
                return { el: img, width: img.naturalWidth || img.width, height: img.naturalHeight || img.height, close: null }
              })
            })
          }
          return loadImageElement(dataUrl).then(function (img) {
            return { el: img, width: img.naturalWidth || img.width, height: img.naturalHeight || img.height, close: null }
          })
        }

        function compressHandoffImage(file, dataUrl, mediaType) {
          return loadDecodedImage(file, dataUrl).then(function (decoded) {
            try {
              var w = decoded.width || 0
              var h = decoded.height || 0
              if (!w || !h) throw new Error('invalid image size')
              var scale = Math.min(1, 1920 / Math.max(w, h))
              if (file.size <= 1.2 * 1024 * 1024 && scale === 1) {
                if (decoded.close) decoded.close()
                return { mediaType: mediaType, data: dataUrlBase64(dataUrl) }
              }
              var canvas = document.createElement('canvas')
              canvas.width = Math.max(1, Math.round(w * scale))
              canvas.height = Math.max(1, Math.round(h * scale))
              var outType = mediaType === 'image/png' ? 'image/png' : (mediaType === 'image/webp' ? 'image/webp' : 'image/jpeg')
              var ctx2d = canvas.getContext('2d')
              if (outType === 'image/jpeg') {
                ctx2d.fillStyle = '#ffffff'
                ctx2d.fillRect(0, 0, canvas.width, canvas.height)
              }
              ctx2d.drawImage(decoded.el, 0, 0, canvas.width, canvas.height)
              if (decoded.close) decoded.close()
              var outUrl = canvas.toDataURL(outType, outType === 'image/png' ? undefined : 0.88)
              return { mediaType: outType, data: dataUrlBase64(outUrl) }
            } catch {
              if (decoded.close) decoded.close()
              return { mediaType: mediaType, data: dataUrlBase64(dataUrl) }
            }
          }, function () {
            return { mediaType: mediaType, data: dataUrlBase64(dataUrl) }
          })
        }

        function fileToHandoffImage(file, index) {
          var mediaType = imageMediaTypeOf(file)
          if (!mediaType) return Promise.reject(new Error('图片「' + (file.name || '') + '」格式不支持，仅支持 PNG、JPEG、WebP 或 GIF'))
          if (file.size > 12 * 1024 * 1024) return Promise.reject(new Error('图片超过 12MB，请先压缩：' + (file.name || '')))
          return readFileDataUrl(file).then(function (dataUrl) {
            var name = cleanImageFileName(file.name, index)
            var makeItem = function (type, base64) {
              return { id: Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8), name: name, mediaType: type, data: base64, preview: 'data:' + type + ';base64,' + base64 }
            }
            if (mediaType === 'image/gif') return makeItem(mediaType, dataUrlBase64(dataUrl))
            return compressHandoffImage(file, dataUrl, mediaType).then(function (res) { return makeItem(res.mediaType, res.data) })
          })
        }

        function addImageFiles(fileList) {
          if (pending) return
          var all = fileList ? Array.prototype.slice.call(fileList) : []
          var imageFiles = all.filter(function (file) {
            if (!file) return false
            var typeOk = typeof file.type === 'string' && file.type.toLowerCase().indexOf('image/') === 0
            var extOk = /\.(png|jpe?g|webp|gif)$/i.test(file.name || '')
            return typeOk || extOk
          })
          if (imageFiles.length === 0) {
            if (all.length > 0) setError('请选择 PNG、JPEG、WebP 或 GIF 图片')
            return
          }
          setReadingImages(true)
          Promise.all(imageFiles.map(function (file, idx) {
            return fileToHandoffImage(file, imagesRef.current.length + idx + 1).then(
              function (item) { return { item: item } },
              function (err) { return { error: err && err.message ? err.message : '读取图片失败' } }
            )
          })).then(function (results) {
            var batchItems = []
            var firstError = null
            results.forEach(function (r) {
              if (r.item) batchItems.push(r.item)
              else if (r.error && !firstError) firstError = r.error
            })
            var merged = mergeHandoffImages(imagesRef.current, batchItems)
            imagesRef.current = merged.images
            setImages(merged.images)
            setReadingImages(false)
            if (firstError) setError(firstError)
            else if (merged.error) setError(merged.error)
          }, function (err) {
            setReadingImages(false)
            setError(err && err.message ? err.message : '读取图片失败')
          })
        }

        useEffect(function () {
          return function () { if (closeTimerRef.current) clearTimeout(closeTimerRef.current) }
        }, [])

        function requestClose() {
          if (pending || closing) return
          setClosing(true)
          closeTimerRef.current = setTimeout(function () { props.onClose() }, 175)
        }

        function groupsOf(data) {
          var groups = data && Array.isArray(data.groups) ? data.groups : (data && data.models && Array.isArray(data.models.groups) ? data.models.groups : [])
          var copy = groups.slice()
          var found = false
          for (var index = 0; index < copy.length; index += 1) {
            var group = copy[index]
            if (!group || group.id !== provider) continue
            if (Array.isArray(group.models) && group.models.some(function (entry) { return entry && entry.id === model })) found = true
          }
          if (!found && provider !== '' && model !== '') {
            copy.push({ id: provider, name: provider, models: [{ id: model, name: model }] })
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
          var p = callTidy('handoffOptions', [state.sessionId]).then(function (raw) {
            if (cancelled) return null
            var out = parseTidyInner(raw)
            if (!out.ok) { setOptionsError(out.error || '读取交接选项失败'); return null }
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
              groups.push({ id: wantedProvider, name: wantedProvider, models: [{ id: wantedModel, name: wantedModel }] })
            }
            var meta = findModel(groups, wantedProvider, wantedModel)
            var efforts = meta && meta.reasoning && Array.isArray(meta.reasoning.efforts) ? meta.reasoning.efforts : []
            var wantedEffort = pickInitialEffort(efforts, current.reasoningEffort, meta && meta.reasoning && meta.reasoning.defaultEffort)
            if (wantedEffort !== '' && !efforts.some(function (entry) { return entry && entry.id === wantedEffort })) {
              efforts = efforts.concat([{ id: wantedEffort, name: wantedEffort }])
            }
            var presets = Array.isArray(data.presets) ? data.presets.slice() : []
            var wantedPreset = current.agentPreset || ''
            if (wantedPreset === '') {
              var defaultPreset = presets.find(function (entry) { return entry && entry.isDefault === true })
              if (defaultPreset) wantedPreset = defaultPreset.id
            }
            if (wantedPreset !== '' && !presets.some(function (entry) { return entry && entry.id === wantedPreset })) {
              presets.push({ id: wantedPreset, name: wantedPreset })
            }
            var loaded = { presets: presets, groups: groups, teamAvailable: data.teamAvailable !== false, current: current }
            optionsRef.current = loaded
            setOptions(loaded)
            setProvider(wantedProvider)
            setModel(wantedModel)
            setEffort(wantedEffort)
            setPreset(wantedPreset)
            setTeamEnabled(current.teamEnabled === true && data.teamAvailable !== false)
            setDraftStatus(data.draft && typeof data.draft.status === 'string' ? data.draft.status : 'idle')
            return loaded
          }, function (caught) { if (!cancelled) setOptionsError(formatRemoteError(caught)); return null })
          optionsPromiseRef.current = p
          return function () { cancelled = true }
        }, [state.sessionId])

        useEffect(function () {
          if (draftStatus !== 'preparing' || typeof state.sessionId !== 'string' || state.sessionId === '') return undefined
          var attempts = 0
          var timer = setInterval(function () {
            attempts += 1
            if (attempts > 16) { clearInterval(timer); return }
            callTidy('tidyCall', [JSON.stringify({ op: 'handoffDraftStatus', sessionId: state.sessionId })]).then(function (raw) {
              var out = parseTidyInner(raw)
              if (out.ok && out.data && typeof out.data.status === 'string') setDraftStatus(out.data.status)
            }, function () {})
          }, 2500)
          return function () { clearInterval(timer) }
        }, [state.sessionId, draftStatus])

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
          var nextEffort = pickInitialEffort(efforts, '', meta && meta.reasoning && meta.reasoning.defaultEffort)
          setEffort(nextEffort)
        }

        function doSubmit(loadedOpts) {
          var curSel = selRef.current || {}
          var selPreset = curSel.preset !== undefined ? curSel.preset : preset
          var selProvider = curSel.provider !== undefined ? curSel.provider : provider
          var selModel = curSel.model !== undefined ? curSel.model : model
          var selEffort = curSel.effort !== undefined ? curSel.effort : effort
          var selTeam = curSel.teamEnabled !== undefined ? curSel.teamEnabled : teamEnabled
          var useOpts = loadedOpts !== undefined ? loadedOpts : options
          var imagePayload = images.map(function (item) { return { name: item.name, mediaType: item.mediaType, data: item.data } })
          var imgCheck = validateHandoffImageList(imagePayload)
          if (!imgCheck.ok) {
            setPending(false)
            setError(imgCheck.error)
            return
          }
          var request
          try { localStorage.setItem('kt-rewind:handoff-auto-send', autoSendFirst ? '1' : '0') } catch { /* ignore */ }
          if (!useOpts) {
            var fallbackPayload = { deferFirstPrompt: !autoSendFirst }
            if (selPreset !== '') fallbackPayload.agentPreset = selPreset
            if (imgCheck.images.length > 0) fallbackPayload.images = imgCheck.images
            request = callTidy('handoffSessionWithOptions', [state.sessionId, focus.trim(), JSON.stringify(fallbackPayload)])
          } else {
            var groups = groupsOf(useOpts)
            var meta = findModel(groups, selProvider, selModel)
            var efforts = meta && meta.reasoning && Array.isArray(meta.reasoning.efforts) ? meta.reasoning.efforts : []
            var payload = { teamEnabled: useOpts.teamAvailable === false ? false : !!selTeam, deferFirstPrompt: !autoSendFirst }
            if (selPreset !== '') payload.agentPreset = selPreset
            if (imgCheck.images.length > 0) payload.images = imgCheck.images
            if (selProvider !== '' && selModel !== '') {
              payload.provider = selProvider
              payload.model = selModel
              if (efforts.length > 0 && selEffort !== '') payload.reasoningEffort = selEffort
            }
            request = callTidy('handoffSessionWithOptions', [state.sessionId, focus.trim(), JSON.stringify(payload)])
          }
          return request.then(function (raw) {
            var outcome = normalizeRemoteOutcome(raw)
            if (!outcome.ok) { setPending(false); setError(outcome.error); return }
            var value = outcome.value || {}
            if (value.ok === false) { setPending(false); setError(value.error || '交接失败'); return }
            props.onClose()
            if (value.deferredPrompt === true) {
              if (typeof value.warning === 'string' && value.warning !== '') showToast('warn', '已创建交接对话（未自动发送）；' + value.warning)
              else showToast('ok', '已填入输入框，选好预设后发送即可')
            } else if (typeof value.warning === 'string' && value.warning !== '') showToast('warn', '已创建交接对话；' + value.warning)
            else showToast('ok', '已创建交接对话并打开')
            if (typeof props.onOpenSession === 'function' && typeof value.sessionId === 'string') props.onOpenSession(value.sessionId)
            if (value.deferredPrompt === true && typeof value.draftText === 'string' && value.draftText !== '') {
              refillDraftWithRetry(ctx, value.sessionId, value.draftText)
            }
          }, function (caught) {
            setPending(false)
            setError(formatRemoteError(caught))
          })
        }

        function submit() {
          if (pending || closing) return
          setPending(true)
          setError(null)
          if (!optionsRef.current && optionsPromiseRef.current) {
            optionsPromiseRef.current.then(function (loaded) {
              doSubmit(optionsRef.current || loaded || null)
            }, function () { doSubmit(null) })
            return
          }
          void doSubmit(options)
        }

        var loading = !options && !optionsError
        var teamAvailable = options ? options.teamAvailable !== false : true
        var currentGroups = options ? groupsOf(options) : []
        var currentMeta = options ? findModel(currentGroups, provider, model) : null
        var efforts = currentMeta && currentMeta.reasoning && Array.isArray(currentMeta.reasoning.efforts) ? currentMeta.reasoning.efforts : []
        if (options && effort !== '' && !efforts.some(function (entry) { return entry && entry.id === effort })) {
          efforts = efforts.concat([{ id: effort, name: effort }])
        }

        // 预设选项数据
        var presetGroups = []
        var presetItems = []
        if (preset === '') presetItems.push({ value: '', label: '默认预设', sub: '' })
        ;(options ? options.presets : []).forEach(function (entry) {
          var parts = presetOptionParts(entry)
          presetItems.push({
            value: entry.id,
            label: parts.label,
            sub: parts.sub,
            disabled: entry.broken === true,
            badge: entry.id === (options.current && options.current.agentPreset) ? '当前' : (entry.isDefault ? '默认' : undefined),
          })
        })
        presetGroups.push({ id: 'presets', label: '', items: presetItems })

        // 模型按 provider 分组
        var modelGroups = currentGroups.map(function (group) {
          var items = (Array.isArray(group.models) ? group.models : []).map(function (entry) {
            var parts = modelOptionParts(entry, group.id)
            var isCur = !!(options.current && options.current.provider === group.id && options.current.model === entry.id)
            return {
              value: JSON.stringify([group.id, entry.id]),
              label: parts.label,
              sub: '',
              badge: isCur ? '当前' : undefined,
            }
          })
          return { id: group.id, label: group.name || group.id, items: items }
        })

        // 当前已选预设的说明文字
        var selectedPresetMeta = null
        if (options) {
          for (var pi = 0; pi < options.presets.length; pi++) {
            if (options.presets[pi] && options.presets[pi].id === preset) selectedPresetMeta = options.presets[pi]
          }
        }
        var selectedModelParts = currentMeta ? modelOptionParts(currentMeta) : null
        var selectedModelLabel = selectedModelParts ? selectedModelParts.label : (model || '默认模型')
        var cur = options && options.current ? options.current : {}
        var sourceTitle = state.displayTitle || shortIdText(state.sessionId)
        var suggestions = ['继续完成当前未做完的工作', '先跑测试并修复报错', '整理改动并提交 PR']

        selRef.current = { preset: preset, provider: provider, model: model, effort: effort, teamEnabled: teamEnabled, focus: focus }
        var footer = createElement('div', { style: { display: 'contents' } },
          createElement('span', { className: 'kt-h-shortcut-hint' }, '⌘ / Ctrl + Enter 生成'),
          createElement(KtBtn, { variant: 'outline', disabled: pending || closing, modalAutofocus: true, onClick: requestClose, 'data-kt-rewind-handoff-cancel': '' }, '取消'),
          createElement(KtBtn, {
            variant: 'primary', minWidth: 112, icon: 'handoff', loading: pending,
            disabled: closing,
            onClick: submit, 'data-kt-rewind-handoff-confirm': '',
          }, pending ? '生成交接中…' : '生成并打开'))

        return createElement(KtModal, {
          open: !closing,
          kind: 'handoff',
          title: '交接为新对话',
          subtitle: '提炼当前对话上下文，在同工作区开启新会话并自动发送第一条消息',
          icon: 'handoff',
          tone: 'accent',
          busy: pending || closing,
          onClose: requestClose,
          footer: footer,
        },
          // 来源对话摘要条
          createElement('div', { className: 'kt-h-source-card' },
            createElement('div', { className: 'kt-h-source-text' },
              createElement('div', { className: 'kt-h-source-kicker' }, '来源对话'),
              createElement('div', { className: 'kt-h-source-title', title: sourceTitle }, sourceTitle)),
            createElement(KtBadge, { tone: 'info' }, '同工作区')),

          // 选项加载/失败状态条（不阻塞填写重点）
          loading ? createElement('div', { className: 'kt-r-effect-bar', 'data-tone': 'info' },
            createElement('span', { className: 'kt-r-effect-icon' }, ktSpin()),
            createElement('span', { style: { fontSize: '12px' } }, '正在读取预设与模型选项…')) : null,
          optionsError ? createElement(KtNotice, {
            kind: 'info',
            text: '预设/模型列表暂时读不到（' + optionsError + '），可直接按来源会话默认配置交接。',
          }) : null,

          // Agent 预设
          createElement('div', { className: 'kt-h-field' },
            createElement('div', { className: 'kt-h-label-row' },
              createElement('label', { htmlFor: 'kt-h-preset-combo', style: { fontSize: '12.5px', fontWeight: 600, color: 'var(--kt-r-text-strong)' } }, 'Agent 预设'),
              createElement('span', { className: 'kt-h-label-meta' }, '角色与工作规则')),
            createElement(KtSelect, {
              inputId: 'kt-h-preset-combo',
              listId: 'kt-h-preset-list',
              ariaLabel: '新对话的 Agent 预设',
              groups: presetGroups,
              value: preset,
              onSelect: function (v) { setPreset(v) },
              disabled: pending || loading,
              dataAttr: 'data-kt-rewind-handoff-preset',
              placeholder: loading ? '加载中…' : '默认预设',
            }),
            selectedPresetMeta && selectedPresetMeta.description
              ? createElement('div', { className: 'kt-h-helper' }, selectedPresetMeta.description)
              : null),

          // 模型
          createElement('div', { className: 'kt-h-field' },
            createElement('div', { className: 'kt-h-label-row' },
              createElement('label', { htmlFor: 'kt-h-model-combo', style: { fontSize: '12.5px', fontWeight: 600, color: 'var(--kt-r-text-strong)' } }, '模型'),
              (cur.model && (cur.model !== model || cur.provider !== provider)) ? createElement('span', { className: 'kt-h-label-meta' }, '来源：' + cur.model) : null),
            createElement(KtSelect, {
              inputId: 'kt-h-model-combo',
              listId: 'kt-h-model-list',
              ariaLabel: '新对话使用的模型',
              groups: modelGroups,
              value: JSON.stringify([provider, model]),
              onSelect: chooseModel,
              disabled: pending || loading,
              dataAttr: 'data-kt-rewind-handoff-model',
              placeholder: loading ? '加载中…' : selectedModelLabel,
            })),

          // 推理等级（chips 一次点击直达）
          createElement('div', { className: 'kt-h-field', 'data-kt-rewind-handoff-effort': '' },
            createElement('div', { className: 'kt-h-label-row' },
              createElement('span', { style: { fontSize: '12.5px', fontWeight: 600, color: 'var(--kt-r-text-strong)' } }, '推理等级'),
              (cur.reasoningEffort && cur.reasoningEffort !== effort) ? createElement('span', { className: 'kt-h-label-meta' }, '来源：' + cur.reasoningEffort) : null),
            efforts.length > 0 && efforts.length <= 8
              ? createElement('div', { className: 'kt-h-efforts', role: 'group', 'aria-label': '推理等级' },
                  efforts.map(function (entry) {
                    var label = effortLabelText(entry)
                    var active = effort === entry.id
                    return createElement('button', {
                      key: 'eff-' + entry.id,
                      type: 'button',
                      className: 'kt-r-chip kt-h-eff-chip',
                      'aria-pressed': active ? 'true' : 'false',
                      disabled: pending || loading,
                      'data-kt-rewind-effort-value': entry.id,
                      onClick: function () { setEffort(entry.id) },
                    }, active ? ktIcon('check', 12) : null, label)
                  }))
              : efforts.length > 8
                ? createElement(KtSelect, {
                    listId: 'kt-h-effort-list',
                    ariaLabel: '推理等级',
                    groups: [{ id: 'eff', label: '', items: efforts.map(function (entry) { return { value: entry.id, label: effortLabelText(entry), sub: '' } }) }],
                    value: effort,
                    onSelect: function (v) { setEffort(v) },
                    disabled: pending || loading,
                  })
                : createElement('div', { className: 'kt-h-helper' }, options ? '当前模型不支持单独设置推理等级' : '加载推理等级…')),

          // 团队协作开关（KtSwitchRow，固定标签+开关同行）
          createElement(KtSwitchRow, {
            label: '为新对话开启团队协作',
            description: teamAvailable
              ? (teamEnabled ? '已开启 Agent Teams：新对话可组建子代理团队分工推进' : '关闭时使用单 Agent 常规模式创建新对话')
              : '当前部署未启用团队协作服务，将按普通模式创建',
            checked: teamEnabled,
            disabled: pending || loading || !teamAvailable,
            onChange: function (next) { setTeamEnabled(next) },
            'data-kt-rewind-handoff-team': '',
          }),

          // 自动发送首条消息开关（关闭则只填入输入框，不锁定预设）
          createElement('div', { className: 'kt-h-field' },
            createElement(KtSwitchRow, {
              label: '自动发送首条消息',
              description: autoSendFirst ? '立即开始回答，首条消息发出后当前预设即锁定' : '只填入输入框不发送，可先在会话里换好 agent 预设再发送',
              checked: autoSendFirst,
              disabled: pending || closing,
              onChange: function (next) { setAutoSendFirst(next) },
            })),

          // 下一段重点
          createElement('div', { className: 'kt-h-field' },
            createElement('div', { className: 'kt-h-label-row' },
              createElement('label', { htmlFor: 'kt-h-focus-textarea', style: { fontSize: '12.5px', fontWeight: 600, color: 'var(--kt-r-text-strong)' } }, '下一段重点（可选）'),
              createElement('span', { className: 'kt-h-label-meta' }, focus.length > 0 ? (focus.length + ' 字' + (draftStatus === 'ready' ? ' · 摘要可复用' : '')) : (draftStatus === 'ready' ? '摘要已就绪 · 直接复用' : draftStatus === 'preparing' ? '正在生成摘要…' : '不填则由摘要自动接续'))),
            createElement('div', { className: 'kt-h-suggest-row' },
              suggestions.map(function (s) {
                return createElement('button', {
                  key: s, type: 'button', className: 'kt-r-chip kt-h-suggest-chip', disabled: pending,
                  onClick: function () { setFocus(function (curFocus) { return curFocus.indexOf(s) !== -1 ? curFocus : (curFocus.trim() ? curFocus.replace(/\s+$/u, '') + '；' + s : s) }) },
                }, s)
              })),
            createElement('div', {
              className: dragActive ? 'kt-h-image-drop-active' : '',
              onDragOver: function (event) {
                event.preventDefault()
                if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
                if (!pending && !dragActive) setDragActive(true)
              },
              onDragLeave: function () { setDragActive(false) },
              onDrop: function (event) {
                event.preventDefault()
                event.stopPropagation()
                setDragActive(false)
                if (!pending && event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files.length > 0) {
                  addImageFiles(event.dataTransfer.files)
                }
              },
            },
              createElement('textarea', {
                id: 'kt-h-focus-textarea',
                ref: focusRef,
                className: 'kt-h-focus-textarea',
                rows: 3,
                'data-kt-rewind-handoff-focus': '',
                placeholder: '例如：继续完成对话框清理并跑测试…',
                value: focus,
                disabled: pending,
                onChange: function (event) { setFocus(event.target.value) },
                onPaste: function (event) {
                  var items = event.clipboardData && event.clipboardData.items ? Array.prototype.slice.call(event.clipboardData.items) : []
                  var files = items.filter(function (it) { return it && it.kind === 'file' && /^image\//i.test(it.type || '') }).map(function (it) { return it.getAsFile() }).filter(Boolean)
                  if (files.length > 0) {
                    event.preventDefault()
                    if (!pending) addImageFiles(files)
                  }
                },
                onKeyDown: function (event) {
                  if (event && (event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                    event.preventDefault()
                    event.stopPropagation()
                    submit()
                  }
                },
              })),
            createElement('div', { className: 'kt-h-image-row' },
              createElement('input', {
                type: 'file',
                accept: 'image/png,image/jpeg,image/webp,image/gif',
                multiple: true,
                style: { display: 'none' },
                ref: fileInputRef,
                'aria-label': '选择交接图片',
                onChange: function (event) {
                  if (event.target.files) addImageFiles(event.target.files)
                  event.target.value = ''
                },
              }),
              createElement('button', {
                type: 'button',
                className: 'kt-r-chip kt-h-suggest-chip',
                disabled: pending || readingImages,
                onClick: function () { if (fileInputRef.current) fileInputRef.current.click() },
                title: '支持 PNG / JPEG / WebP / GIF，可直接粘贴或拖入',
              }, ktIcon('image', 13), images.length > 0 ? ('图片 ' + images.length + '/6') : '添加图片'),
              readingImages ? createElement('span', { style: { fontSize: '12px', color: 'var(--kt-r-text-muted)' } }, '处理图片中…') : null),
            images.length > 0
              ? createElement('div', { className: 'kt-h-image-list' },
                  images.map(function (item) {
                    return createElement('div', { key: item.id, className: 'kt-h-image-thumb' },
                      createElement('img', { src: item.preview, alt: item.name, title: item.name }),
                      createElement('button', {
                        type: 'button',
                        className: 'kt-h-image-remove',
                        'aria-label': '移除图片 ' + item.name,
                        disabled: pending,
                        onClick: function () {
                          var next = imagesRef.current.filter(function (entry) { return entry.id !== item.id })
                          imagesRef.current = next
                          setImages(next)
                        },
                      }, '×'))
                  }))
              : null),

          error ? createElement(KtNotice, { kind: 'error', text: error, onDismiss: function () { setError(null) } }) : null
        )
      }

      // --- 弹框：移入回收站（右键菜单危险操作二次确认）---
      function TidyTrashDialog(props) {
        var pendingPair = useState(false)
        var pending = pendingPair[0]
        var setPending = pendingPair[1]
        var closingPair = useState(false)
        var closing = closingPair[0]
        var setClosing = closingPair[1]
        var errorPair = useState(null)
        var error = errorPair[0]
        var setError = errorPair[1]
        var closeTimerRef = useRef(null)
        var state = props.state || {}
        useEffect(function () { return function () { if (closeTimerRef.current) clearTimeout(closeTimerRef.current) } }, [])

        function requestClose() {
          if (pending || closing) return
          setClosing(true)
          closeTimerRef.current = setTimeout(function () { props.onClose() }, 175)
        }

        function submit() {
          if (pending || closing) return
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
        return createElement(KtModal, {
          open: !closing,
          kind: 'tidy-trash',
          title: '移入回收站？',
          subtitle: state.displayTitle || shortIdText(state.sessionId),
          icon: 'trash',
          tone: 'warn',
          busy: pending || closing,
          onClose: requestClose,
          footer: createElement('div', { style: { display: 'contents' } },
            createElement(KtBtn, { variant: 'outline', modalAutofocus: true, disabled: pending || closing, onClick: requestClose, 'data-kt-rewind-trash-cancel': '' }, '取消'),
            createElement(KtBtn, { variant: 'dangerSolid', minWidth: 104, loading: pending, onClick: submit, 'data-kt-rewind-trash-confirm': '' }, pending ? '处理中…' : '移入回收站')),
        },
          createElement('div', { className: 'kt-r-effect-bar', 'data-tone': 'warn' },
            createElement('span', { className: 'kt-r-effect-icon' }, ktIcon('info', 15)),
            createElement('span', null, '将移入 1 个对话' + (bytes > 0 ? '（约 ' + formatBytesText(bytes) + '）' : '') + '。保留期内可从「设置 → 对话整理 → 回收站」一键恢复原路径。')),
          createElement('div', { className: 'kt-r-bullet-list' },
            ['运行中、置顶或已受保护的对话不会被移入回收站。', '保留期满后会被物理清理；如需立即找回请在到期前恢复。'].map(function (t, i) {
              return createElement('div', { key: i, className: 'kt-r-bullet' }, createElement('span', { className: 'kt-r-bullet-ico' }, ktIcon('checkCircle', 14)), createElement('span', null, t))
            })),
          error ? createElement(KtNotice, { kind: 'error', text: error, onDismiss: function () { setError(null) } }) : null)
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
        var errPair = useState(null)
        var error = errPair[0]
        var setError = errPair[1]
        var tickPair = useState(0)
        var tick = tickPair[0]
        var setTick = tickPair[1]
        useEffect(function () {
          var alive = true
          setInfo(null)
          setError(null)
          callTidy('tidyCall', [JSON.stringify({ op: 'sessionInfo', sessionId: sessionId })]).then(function (raw) {
            if (!alive) return
            var out = parseTidyInner(raw)
            if (out.ok && out.data && typeof out.data === 'object') {
              setInfo(out.data)
              setError(null)
            } else {
              setError(out.error || '读取会话信息失败')
            }
          }, function (caught) {
            if (!alive) return
            setError(formatRemoteError(caught) || '读取会话信息失败')
          })
          return function () { alive = false }
        }, [sessionId, tick])
        return {
          info: info,
          error: error,
          reload: function () { setTick(function (n) { return n + 1 }) },
        }
      }

      function SessionInfoErrorItem(props) {
        return createElement('button', {
          type: 'button',
          role: 'menuitem',
          className: 'kt-rewind-menu-item',
          'data-kt-rewind-menu': props.menu,
          title: props.error || '',
          onClick: function () {
            dismissMenu(props.menuPair)
            props.onRetry()
          },
        }, '会话信息读取失败，点击重试')
      }

      function HandoffMenuItem(props) {
        var menuPair = typeof props.useMenuOpenState === 'function' ? props.useMenuOpenState() : null
        var extra = useSessionExtraInfo(props.sessionId)
        var info = extra.info
        if (extra.error && !info) return createElement(SessionInfoErrorItem, { menu: 'handoff', menuPair: menuPair, error: extra.error, onRetry: extra.reload })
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
        var extra = useSessionExtraInfo(props.sessionId)
        var info = extra.info
        var busyPair = useState(false)
        var busy = busyPair[0]
        var setBusy = busyPair[1]
        var label = info && info.protected ? '取消保护' : '保护对话'
        if (extra.error && !info) return createElement(SessionInfoErrorItem, { menu: 'protect', menuPair: menuPair, error: extra.error, onRetry: extra.reload })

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
            extra.reload()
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
        var extra = useSessionExtraInfo(props.sessionId)
        var info = extra.info
        var busyPair = useState(false)
        var busy = busyPair[0]
        var setBusy = busyPair[1]
        var archived = !!(info && info.archived)
        var blocked = !!info && !archived && (info.live === true || info.pinned === true)
        var label = archived ? '取消归档' : '立即归档'
        var reason = !info ? '' : blocked ? (info.pinned ? '置顶对话不可归档（先取消置顶）' : '会话正在使用中') : ''
        if (extra.error && !info) return createElement(SessionInfoErrorItem, { menu: 'archive', menuPair: menuPair, error: extra.error, onRetry: extra.reload })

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
            extra.reload()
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
        var extra = useSessionExtraInfo(props.sessionId)
        var info = extra.info
        var blocked = !!info && (info.live === true || info.pinned === true || info.protected === true)
        var reason = !info ? '' : info.live ? '会话正在使用中' : info.pinned ? '置顶对话不可删除（先取消置顶）' : info.protected ? '受保护的对话永不删除（先取消保护）' : ''
        if (extra.error && !info) return createElement(SessionInfoErrorItem, { menu: 'trash', menuPair: menuPair, error: extra.error, onRetry: extra.reload })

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

      // --- 设置页「对话整理」标签页（settings.section）· Flexoki Ink & Copper 设计系统 ---

      var KT_ICON_PATHS = {
        layers: ['M12 3 L21 7.5 L12 12 L3 7.5 Z', 'M3 12 L12 16.5 L21 12', 'M3 16.5 L12 21 L21 16.5'],
        sliders: ['M4 7 H10', 'M14 7 H20', 'M4 17 H14', 'M18 17 H20', 'M10 4.5 V9.5', 'M14 14.5 V19.5'],
        trash: ['M4 7 H20', 'M9 7 V4.5 H15 V7', 'M6.5 7 L7.5 20 H16.5 L17.5 7', 'M10 11 V16', 'M14 11 V16'],
        archive: ['M3.5 4.5 H20.5 V8.5 H3.5 Z', 'M5 8.5 V19.5 H19 V8.5', 'M10 12 H14'],
        shield: ['M12 3 L20 6 V11.5 C20 16.5 16.5 19.8 12 21 C7.5 19.8 4 16.5 4 11.5 V6 Z', 'M9 12 L11.2 14.2 L15.2 10'],
        clock: ['M12 21 A9 9 0 1 1 12 3 A9 9 0 1 1 12 21 Z', 'M12 7 V12 L15.2 14'],
        check: ['M5 12.5 L9.5 17 L19 7.5'],
        checkCircle: ['M12 21 A9 9 0 1 1 12 3 A9 9 0 1 1 12 21 Z', 'M8.2 12.3 L10.8 14.8 L15.8 9.6'],
        x: ['M6 6 L18 18', 'M18 6 L6 18'],
        alert: ['M12 3.5 L21 19.5 H3 Z', 'M12 9.5 V14', 'M12 17 H12.01'],
        info: ['M12 21 A9 9 0 1 1 12 3 A9 9 0 1 1 12 21 Z', 'M12 11 V16', 'M12 7.5 H12.01'],
        refresh: ['M20 11 A8 8 0 0 0 6.3 6.3 L4 8.5', 'M4 4 V8.5 H8.5', 'M4 13 A8 8 0 0 0 17.7 17.7 L20 15.5', 'M20 20 V15.5 H15.5'],
        chevronRight: ['M9.5 5.5 L16 12 L9.5 18.5'],
        chevronDown: ['M6 9 L12 15 L18 9'],
        handoff: ['M4 5 H12', 'M4 12 H10', 'M4 19 H12', 'M15 7 L21 12 L15 17', 'M21 12 H11'],
        copy: ['M9 9 H19 V19 H9 Z', 'M15 9 V5 H5 V15 H9'],
        edit: ['M14.5 5.5 L18.5 9.5 L8 20 H4 V16 Z', 'M12.5 7.5 L16.5 11.5'],
        folder: ['M3 6.5 H9 L11 8.5 H21 V19.5 H3 Z'],
        undo: ['M8 5 L4 9 L8 13', 'M4 9 H14.5 A5.5 5.5 0 0 1 14.5 20 H11'],
        minus: ['M5 12 H19'],
        plus: ['M12 5 V19', 'M5 12 H19'],
        zap: ['M13 2.5 L4.5 13.5 H11.5 L10.5 21.5 L19.5 10 H12.5 Z'],
        compress: ['M5 12 H19', 'M12 3 V9', 'M9.5 6.5 L12 9 L14.5 6.5', 'M12 21 V15', 'M9.5 17.5 L12 15 L14.5 17.5'],
        eraser: ['M6 20 H21', 'M4.5 15.5 L13 7 A2 2 0 0 1 16 7 L20 11 A2 2 0 0 1 20 14 L13.5 20.5 H8.5 Z', 'M8.5 11.5 L15.5 18.5'],
        lock: ['M6 11 H18 V20 H6 Z', 'M8.5 11 V7.5 A3.5 3.5 0 0 1 15.5 7.5 V11'],
        sparkle: ['M12 3 L14.2 9.8 L21 12 L14.2 14.2 L12 21 L9.8 14.2 L3 12 L9.8 9.8 Z'],
        image: ['M4 5 H20 V19 H4 Z', 'M4 15 L9 10 L13 14 L16 11 L20 15', 'M9 9 H9.01'],
      }

      function ktIcon(name, size) {
        var paths = KT_ICON_PATHS[name] || KT_ICON_PATHS.info
        var edge = size || 16
        return createElement('svg', {
          key: 'icon-' + name,
          width: edge,
          height: edge,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.75,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
          style: { display: 'block', flex: 'none' },
        }, paths.map(function (d, i) { return createElement('path', { key: i, d: d }) }))
      }

      function ktSpin() {
        return createElement('span', { key: 'kt-spin', className: 'kt-r-spin', 'aria-hidden': 'true' })
      }

      function badgeToneClass(tone) {
        if (tone === 'good') return 'kt-r-badge-good'
        if (tone === 'warn') return 'kt-r-badge-warn'
        if (tone === 'danger') return 'kt-r-badge-danger'
        if (tone === 'info') return 'kt-r-badge-info'
        if (tone === 'cyan') return 'kt-r-badge-cyan'
        if (tone === 'accent') return 'kt-r-badge-accent'
        return 'kt-r-badge-neutral'
      }

      function tileToneClass(tone) {
        if (tone === 'good') return 'kt-r-icon-tile-good'
        if (tone === 'warn') return 'kt-r-icon-tile-warn'
        if (tone === 'danger') return 'kt-r-icon-tile-danger'
        if (tone === 'info') return 'kt-r-icon-tile-info'
        if (tone === 'cyan') return 'kt-r-icon-tile-cyan'
        if (tone === 'accent') return 'kt-r-icon-tile-accent'
        return 'kt-r-icon-tile-neutral'
      }

      function KtBtn(props) {
        var cls = 'kt-r-btn'
        var variant = props.variant || 'outline'
        if (variant === 'primary') cls += ' kt-r-btn-primary'
        else if (variant === 'ghost') cls += ' kt-r-btn-ghost'
        else if (variant === 'dangerSolid') cls += ' kt-r-btn-danger-solid'
        else if (variant === 'dangerGhost') cls += ' kt-r-btn-danger-ghost'
        else if (variant === 'warnOutline') cls += ' kt-r-btn-warn-outline'
        if (props.size === 'sm') cls += ' kt-r-btn-sm'
        if (props.className) cls += ' ' + props.className
        var iconNode = props.loading
          ? ktSpin()
          : (props.icon ? createElement('span', { key: 'b-ico', style: { display: 'inline-flex' }, 'aria-hidden': 'true' }, ktIcon(props.icon, props.size === 'sm' ? 13 : 14)) : null)
        var btnProps = {
          type: 'button',
          className: cls,
          disabled: props.disabled || props.loading === true,
          title: props.title,
          'aria-label': props['aria-label'],
          'aria-expanded': props['aria-expanded'],
          'data-modal-autofocus': props.modalAutofocus ? true : undefined,
          'data-kt-rewind-tidy-save': props.dataSave ? '' : undefined,
          'data-kt-rewind-tidy-refresh': props.dataRefresh ? '' : undefined,
          style: props.minWidth ? { minWidth: props.minWidth } : undefined,
          onClick: props.onClick,
        }
        Object.keys(props).forEach(function (k) {
          if (k.indexOf('data-') === 0 && btnProps[k] === undefined) btnProps[k] = props[k]
        })
        return createElement('button', btnProps, [iconNode, createElement('span', { key: 'b-label' }, props.children)])
      }

      function KtBadge(props) {
        return createElement('span', { className: 'kt-r-badge ' + badgeToneClass(props.tone), title: props.title }, props.children)
      }

      function KtSwitchRow(props) {
        var inputProps = {
          type: 'checkbox',
          role: 'switch',
          className: 'kt-r-switch',
          checked: props.checked === true,
          disabled: props.disabled === true,
          'data-kt-rewind-tidy-field': props.fieldKey || undefined,
          'data-kt-rewind-compact-replace': props.compactReplace ? '' : undefined,
          onChange: function (event) { props.onChange(!!(event && event.target && event.target.checked)) },
        }
        Object.keys(props).forEach(function (k) {
          if (k.indexOf('data-') === 0 && inputProps[k] === undefined) inputProps[k] = props[k]
        })
        return createElement('label', { className: 'kt-r-switch-row', 'data-tone': props.tone || undefined },
          createElement('span', { className: 'kt-r-switch-text' },
            createElement('span', { className: 'kt-r-switch-title' }, props.label),
            props.description ? createElement('span', { className: 'kt-r-switch-desc' }, props.description) : null),
          createElement('input', inputProps))
      }

      function KtStepperField(props) {
        var meta = TIDY_FIELD_META[props.fieldKey] || { label: props.fieldKey, unit: '' }
        var min = meta.min || 1
        var max = meta.max || 9999
        function stepBy(dir) {
          var cur = Number(String(props.value == null ? '' : props.value).trim())
          var base = isFiniteNumber(cur) && String(props.value).trim() !== '' ? cur : min
          var next = Math.max(min, Math.min(max, Math.trunc(base) + dir))
          props.onChange(props.fieldKey, String(next))
        }
        return createElement('div', { className: 'kt-r-num-field', 'data-invalid': props.error ? 'true' : 'false' },
          createElement('div', { className: 'kt-r-num-label' }, props.label || meta.label),
          createElement('div', { className: 'kt-r-num-hint' }, props.hint || ''),
          createElement('div', { className: 'kt-r-num-control' },
            createElement('div', { className: 'kt-r-stepper' },
              createElement('button', { type: 'button', className: 'kt-r-step-btn', 'aria-label': meta.label + '减少', disabled: props.disabled, onClick: function () { stepBy(-1) } }, ktIcon('minus', 13)),
              createElement('input', {
                type: 'number',
                inputMode: 'numeric',
                autoComplete: 'off',
                name: (props.namePrefix || 'kt') + '-' + props.fieldKey,
                className: 'kt-r-step-input',
                min: min,
                max: max,
                step: 1,
                'data-kt-rewind-tidy-field': props.fieldKey,
                value: props.value === undefined || props.value === null ? '' : String(props.value),
                disabled: props.disabled,
                'aria-label': meta.label,
                'aria-invalid': props.error ? 'true' : 'false',
                onChange: function (event) { props.onChange(props.fieldKey, event && event.target ? String(event.target.value) : '') },
              }),
              createElement('button', { type: 'button', className: 'kt-r-step-btn', 'aria-label': meta.label + '增加', disabled: props.disabled, onClick: function () { stepBy(1) } }, ktIcon('plus', 13))),
            createElement('span', { className: 'kt-r-num-unit' }, meta.unit)),
          props.error ? createElement('div', { className: 'kt-r-field-err', role: 'alert' }, props.error) : null)
      }

      function KtPolicyGrid(props) {
        var hints = props.hints || {
          archiveAfterDays: '未归档且闲置满此天数',
          deleteAfterDays: '已归档且闲置满此天数',
          trashRetentionDays: '满期后可彻底清理',
          checkIntervalMinutes: '后台自动巡检的频率',
        }
        var keys = ['archiveAfterDays', 'deleteAfterDays', 'trashRetentionDays', 'checkIntervalMinutes']
        return createElement('div', { className: 'kt-r-grid-2' },
          keys.map(function (key) {
            return createElement(KtStepperField, {
              key: key,
              fieldKey: key,
              label: TIDY_FIELD_META[key].label,
              hint: hints[key],
              namePrefix: props.namePrefix,
              value: props.values[key],
              error: props.errors ? props.errors[key] : undefined,
              disabled: props.disabled,
              onChange: props.onChange,
            })
          }))
      }

      // --- Motion helpers（WAAPI + CSS transitions，可中断；按用户要求不随系统减弱动效降级）。---
      var KT_EASE_OUT = 'cubic-bezier(0.23, 1, 0.32, 1)'

      /** 平滑折叠面板：height + opacity 200ms ease-out；关闭时 inert 防 Tab 进入。 */
      function KtCollapse(props) {
        var open = props.open === true
        var outerRef = useRef(null)
        var innerRef = useRef(null)
        var firstRef = useRef(true)
        var prevOpenRef = useRef(open)

        useLayoutEffect(function () {
          var el = outerRef.current
          var inner = innerRef.current
          if (!el || !inner) return
          el.style.overflow = 'hidden'
          if (firstRef.current) {
            firstRef.current = false
            el.style.height = open ? 'auto' : '0px'
            el.style.opacity = open ? '1' : '0'
            el.inert = !open
            return
          }
          if (prevOpenRef.current === open) return
          prevOpenRef.current = open
          el.inert = !open
          // 先读当前视觉高度再取消旧动画，保证中途反向点击不跳变
          var fromH = el.getBoundingClientRect().height
          var fromOpacity = Number(getComputedStyle(el).opacity) || (open ? 0.4 : 1)
          if (typeof el.getAnimations === 'function') el.getAnimations().forEach(function (a) { a.cancel() })
          if (inner && typeof inner.getAnimations === 'function') inner.getAnimations().forEach(function (a) { a.cancel() })
          var toH = open ? inner.offsetHeight : 0
          el.style.height = toH + 'px'
          el.style.opacity = open ? '1' : '0'
          if (typeof el.animate !== 'function') {
            el.style.height = open ? 'auto' : '0px'
            return
          }
          var innerAnim = null
          var anim = el.animate([
            { height: fromH + 'px', opacity: String(Math.max(0, Math.min(1, fromOpacity))) },
            { height: toH + 'px', opacity: open ? '1' : '0' },
          ], { duration: 280, easing: KT_EASE_OUT })
          if (inner && typeof inner.animate === 'function') {
            try {
              innerAnim = inner.animate([
                { transform: 'translate3d(0, ' + (open ? '-12px' : '0') + 'px, 0)' },
                { transform: 'translate3d(0, ' + (open ? '0' : '-8px') + 'px, 0)' },
              ], { duration: 260, easing: KT_EASE_OUT, fill: 'backwards' })
            } catch { innerAnim = null }
          }
          anim.onfinish = function () {
            el.style.height = open ? 'auto' : '0px'
            try { anim.cancel() } catch { /* noop */ }
            if (innerAnim) { try { innerAnim.cancel() } catch { /* noop */ } }
          }
        }, [open])

        useEffect(function () {
          return function () {
            if (outerRef.current && typeof outerRef.current.getAnimations === 'function') {
              outerRef.current.getAnimations().forEach(function (a) { try { a.cancel() } catch { /* noop */ } })
            }
          }
        }, [])

        return createElement('div', { ref: outerRef, className: 'kt-r-collapse' },
          createElement('div', { ref: innerRef, className: 'kt-r-collapse-inner' }, props.children))
      }

      /** 流水线数字胶囊：数值变化时做一次轻微回弹（transform only，过渡式可中断）。 */
      function KtPipePill(props) {
        var text = String(props.children)
        var pillRef = useRef(null)
        var prevTextRef = useRef(text)
        useLayoutEffect(function () {
          if (prevTextRef.current === text) return
          prevTextRef.current = text
          var el = pillRef.current
          if (!el || typeof el.animate !== 'function') return
          if (typeof el.getAnimations === 'function') el.getAnimations().forEach(function (a) { a.cancel() })
          try {
            el.animate([
              { transform: 'scale(1.14)' },
              { transform: 'scale(1)' },
            ], { duration: 220, easing: KT_EASE_OUT })
          } catch { /* noop */ }
        }, [text])
        return createElement('span', { ref: pillRef, className: 'kt-r-pipe-pill' }, text)
      }

      /** 文案变更时平滑淡入上浮（WAAPI，只动 opacity/transform）。 */
      function KtFadeText(props) {
        var text = String(props.children == null ? '' : props.children)
        var spanRef = useRef(null)
        var prevRef = useRef(text)
        useLayoutEffect(function () {
          if (prevRef.current === text) return
          prevRef.current = text
          var el = spanRef.current
          if (!el || typeof el.animate !== 'function') return
          if (typeof el.getAnimations === 'function') el.getAnimations().forEach(function (a) { try { a.cancel() } catch {} })
          try {
            var anim = el.animate([
              { opacity: 0.25, transform: 'translate3d(0, 4px, 0)' },
              { opacity: 1, transform: 'translate3d(0, 0, 0)' },
            ], { duration: 200, easing: KT_EASE_OUT })
            anim.finished.then(function () { try { anim.cancel() } catch {} }).catch(function () {})
          } catch { /* noop */ }
        }, [text])
        return createElement('span', { ref: spanRef, style: { minWidth: 0 } }, text)
      }

      /** Tab 角标数字变化时轻弹一下。 */
      function KtCountPop(props) {
        var spanRef = useRef(null)
        var prevRef = useRef(props.value)
        useLayoutEffect(function () {
          if (prevRef.current === props.value) return
          prevRef.current = props.value
          var el = spanRef.current
          if (!el || typeof el.animate !== 'function') return
          try {
            var anim = el.animate([
              { transform: 'scale(1.24)' },
              { transform: 'scale(1)' },
            ], { duration: 210, easing: KT_EASE_OUT })
            anim.finished.then(function () { try { anim.cancel() } catch {} }).catch(function () {})
          } catch { /* noop */ }
        }, [props.value])
        return createElement('span', { ref: spanRef, className: props.className, title: props.title }, props.children)
      }

      /**
       * Tab 舞台：切换时保留旧面板短暂交叉滑动 + 容器高度平滑过渡，结束才卸载旧面板。
       * 各面板 wrapper 以 tab key 作为 React key，复用已有 DOM 节点，不整块销毁重建。
       */
      function KtTabStage(props) {
        var activeKey = props.activeKey
        var order = props.order || ['compact', 'tidy', 'trash']
        var stagePair = useState({ current: activeKey, previous: null, dir: 1 })
        var stage = stagePair[0]
        var setStage = stagePair[1]
        if (stage.current !== activeKey) {
          setStage({ current: activeKey, previous: stage.current, dir: tabSwitchDirection(stage.current, activeKey, order) })
        }
        var boxRef = useRef(null)
        var wrapMapRef = useRef({})
        var runSeqRef = useRef(0)
        var cardAnimsRef = useRef([])

        useLayoutEffect(function () {
          var box = boxRef.current
          var cur = wrapMapRef.current[stage.current]
          var prev = stage.previous !== null ? wrapMapRef.current[stage.previous] : null
          if (!box || !cur) return undefined
          var seq = ++runSeqRef.current
          if (typeof box.getAnimations === 'function') box.getAnimations().forEach(function (a) { a.cancel() })
          if (typeof cur.getAnimations === 'function') cur.getAnimations().forEach(function (a) { a.cancel() })
          cardAnimsRef.current.forEach(function (a) { try { a.cancel() } catch { /* noop */ } })
          cardAnimsRef.current = []

          if (!prev || prev === cur || typeof cur.animate !== 'function') {
            box.style.height = ''
            box.style.overflow = ''
            return undefined
          }

          cur.inert = false
          prev.inert = true
          var h1 = cur.offsetHeight
          var h0 = prev.offsetHeight || box.getBoundingClientRect().height
          var keyboard = props.viaKeyboardRef && props.viaKeyboardRef.current === true
          var duration = keyboard ? 150 : 320
          box.style.overflow = 'hidden'
          box.style.height = h0 + 'px'

          var anims = []
          try {
            if (Math.abs(h1 - h0) > 1) {
              anims.push(box.animate([{ height: h0 + 'px' }, { height: h1 + 'px' }], { duration: duration, easing: KT_EASE_OUT, fill: 'forwards' }))
            }
            var slide = keyboard ? 0 : 68
            var enterFrames = slide
              ? [
                  { opacity: 0, transform: 'translate3d(' + (stage.dir * slide) + 'px, 0, 0) scale(0.96)' },
                  { opacity: 1, transform: 'translate3d(' + (stage.dir * -5) + 'px, 0, 0) scale(1.004)', offset: 0.78 },
                  { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
                ]
              : [{ opacity: 0 }, { opacity: 1 }]
            anims.push(cur.animate(enterFrames, { duration: duration, easing: KT_EASE_OUT }))

            if (typeof prev.getAnimations === 'function') prev.getAnimations().forEach(function (a) { a.cancel() })
            var outFrames = keyboard
              ? [{ opacity: 1 }, { opacity: 0 }]
              : [
                  { opacity: 1, transform: 'translate3d(0, 0, 0) scale(1)' },
                  { opacity: 0, transform: 'translate3d(' + (-stage.dir * 52) + 'px, 0, 0) scale(0.96)' },
                ]
            anims.push(prev.animate(outFrames, { duration: keyboard ? 120 : 200, easing: KT_EASE_OUT, fill: 'forwards' }))

            // 卡片级错峰上浮入场（每次切页签都播放，明显可见但不阻塞点击）
            if (!keyboard && typeof cur.querySelectorAll === 'function') {
              var cards = Array.prototype.slice.call(cur.querySelectorAll('.kt-r-card')).slice(0, 8)
              var cardDelays = [0, 35, 70, 105, 130, 155, 180, 200]
              cards.forEach(function (card, ci) {
                try {
                  var ca = card.animate([
                    { opacity: 0, transform: 'translate3d(0, 20px, 0)' },
                    { opacity: 1, transform: 'translate3d(0, 0, 0)' },
                  ], { duration: 300, delay: cardDelays[ci] || 120, easing: KT_EASE_OUT, fill: 'backwards' })
                  cardAnimsRef.current.push(ca)
                  ca.finished.then(function () { try { ca.cancel() } catch { /* noop */ } }).catch(function () {})
                } catch { /* noop */ }
              })
            }
          } catch { /* WAAPI 不可用时降级 */ }

          var timer = setTimeout(function () {
            if (runSeqRef.current !== seq) return
            anims.forEach(function (a) { try { a.cancel() } catch { /* noop */ } })
            box.style.height = ''
            box.style.overflow = ''
            if (wrapMapRef.current[stage.previous]) wrapMapRef.current[stage.previous].inert = true
            setStage(function (s) { return s.previous === null ? s : Object.assign({}, s, { previous: null }) })
          }, duration + 40)

          if (props.viaKeyboardRef) props.viaKeyboardRef.current = false
          return function () { clearTimeout(timer) }
        }, [stage.current, stage.previous])

        var keysToRender = stage.previous !== null && stage.previous !== stage.current
          ? [stage.previous, stage.current]
          : [stage.current]

        return createElement('div', { ref: boxRef, className: 'kt-r-stage' },
          keysToRender.map(function (keyName) {
            var exiting = keyName !== stage.current
            return createElement('div', {
              key: keyName,
              className: 'kt-r-stage-item',
              'data-exiting': exiting ? 'true' : 'false',
              'aria-hidden': exiting ? 'true' : undefined,
              ref: function (node) {
                if (node) { wrapMapRef.current[keyName] = node; node.inert = exiting } else { delete wrapMapRef.current[keyName] }
              },
            }, props.renderPanel(keyName))
          }))
      }

      function KtFallbackModal(props) {
        useEffect(function () {
          function onKeyDown(event) {
            if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              if (!props.busy) props.onClose()
            }
          }
          document.addEventListener('keydown', onKeyDown, true)
          return function () { document.removeEventListener('keydown', onKeyDown, true) }
        }, [props.busy, props.onClose])
        if (createPortal) {
          return createPortal(createElement('div', { className: 'kt-r-fallback-root', role: 'presentation', onMouseDown: function (event) { if (event.target === event.currentTarget && !props.busy) props.onClose() } },
            createElement('div', { role: 'dialog', 'aria-modal': 'true', 'aria-label': props.title, style: { width: 'min(500px, 100%)', background: 'var(--kt-r-bg-card)', borderRadius: '20px', border: '1px solid var(--kt-r-border-strong)', boxShadow: 'var(--kt-r-pop-shadow)', overflow: 'hidden' } }, props.frame)),
          document.body)
        }
        return null
      }

      function KtModal(props) {
        var openProp = props.open !== false
        var renderedPair = useState(openProp)
        var rendered = renderedPair[0]
        var setRendered = renderedPair[1]
        var mountedPair = useState(false)
        var mounted = mountedPair[0]
        var setMounted = mountedPair[1]
        var closeTimerRef = useRef(null)
        var rafRef = useRef(null)
        if (openProp && !rendered) setRendered(true)

        useEffect(function () {
          if (closeTimerRef.current) { clearTimeout(closeTimerRef.current); closeTimerRef.current = null }
          if (openProp) {
            rafRef.current = setTimeout(function () { setMounted(true) }, 20)
          } else {
            setMounted(true)
            closeTimerRef.current = setTimeout(function () {
              setRendered(false)
              setMounted(false)
            }, 175)
          }
          return function () {
            if (closeTimerRef.current) { clearTimeout(closeTimerRef.current); closeTimerRef.current = null }
            if (rafRef.current) { clearTimeout(rafRef.current); rafRef.current = null }
          }
        }, [openProp])

        if (!rendered) return null
        var frame = createElement('div', {
          className: 'kt-r-modal-frame',
          'data-kt-r-modal': props.kind || '',
          'data-state': openProp ? 'open' : 'closed',
          'data-mounted': mounted ? 'true' : 'false',
        },
          createElement('div', { className: 'kt-r-modal-head' },
            props.icon ? createElement('div', { className: 'kt-r-icon-tile ' + tileToneClass(props.tone) }, ktIcon(props.icon, 16)) : null,
            createElement('div', { className: 'kt-r-modal-head-text' },
              createElement('h3', { className: 'kt-r-modal-title' }, props.title),
              props.subtitle ? createElement('p', { className: 'kt-r-modal-sub' }, props.subtitle) : null),
            createElement('button', { type: 'button', className: 'kt-r-icon-btn', 'aria-label': '关闭弹窗', disabled: props.busy === true, onClick: props.onClose }, ktIcon('x', 15))),
          createElement('div', { className: 'kt-r-modal-scroll' }, props.children),
          props.footer ? createElement('div', { className: 'kt-r-modal-foot' }, props.footer) : null)
        if (uiPrimitives && typeof uiPrimitives.Modal === 'function') {
          return createElement(uiPrimitives.Modal, {
            open: true,
            onClose: function () { if (openProp && !props.busy) props.onClose() },
            title: props.title,
            closeLabel: '关闭',
            headless: true,
            backdropBlur: false,
            className: 'kt-r-modal-shell',
          }, frame)
        }
        return createElement(KtFallbackModal, { title: props.title, busy: props.busy, onClose: props.onClose, frame: frame })
      }

      function KtNotice(props) {
        if (!props.text) return null
        var isErr = props.kind === 'error'
        return createElement('div', { className: 'kt-r-notice ' + (isErr ? 'kt-r-notice-error' : 'kt-r-notice-info'), role: isErr ? 'alert' : 'status', 'data-kt-rewind-tidy-error': isErr ? '' : undefined, 'data-kt-rewind-tidy-message': !isErr ? '' : undefined },
          createElement('span', { style: { display: 'inline-flex', flex: 'none', marginTop: '1px' }, 'aria-hidden': 'true' }, ktIcon(isErr ? 'alert' : 'info', 15)),
          createElement('div', { className: 'kt-r-notice-text' }, props.text),
          props.onDismiss ? createElement('button', { type: 'button', className: 'kt-r-icon-btn kt-r-notice-close', style: { width: '22px', height: '22px' }, 'aria-label': '关闭提示', onClick: props.onDismiss }, ktIcon('x', 13)) : null)
      }

      function KtCard(props) {
        return createElement('section', { className: 'kt-r-card' + (props.hero ? ' kt-r-card-hero' : ''), 'data-pending': props.hero ? (props.heroPending ? 'true' : 'false') : undefined, 'aria-label': props.title, style: props.style },
          createElement('div', { className: 'kt-r-card-head' },
            createElement('div', { className: 'kt-r-card-head-left' },
              props.icon ? createElement('span', { className: 'kt-r-icon-tile ' + tileToneClass(props.iconTone) }, ktIcon(props.icon, 15)) : null,
              createElement('div', { style: { minWidth: 0 } },
                createElement('h3', { className: 'kt-r-card-title' }, props.title),
                props.subtitle ? createElement('p', { className: 'kt-r-card-sub' }, props.subtitle) : null)),
            props.right ? createElement('div', { className: 'kt-r-card-right' }, props.right) : null),
          props.children)
      }

      function ContextGuardMinToolsRow(props) {
        var valueProp = Math.max(1, Math.floor(Number(props.value) || 10))
        var draftPair = useState(String(valueProp))
        var draft = draftPair[0]
        var setDraft = draftPair[1]
        var focusedRef = useRef(false)
        useEffect(function () {
          if (!focusedRef.current) setDraft(String(valueProp))
        }, [valueProp])
        function commit() {
          var n = Number(String(draft).trim())
          if (!isFinite(n) || n < 1) {
            setDraft(String(valueProp))
            return
          }
          n = Math.min(10000, Math.floor(n))
          setDraft(String(n))
          if (n !== valueProp) props.onSave(n)
        }
        return createElement('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap', paddingTop: '4px' } },
          createElement('div', { style: { minWidth: 0 } },
            createElement('div', { className: 'kt-r-switch-title' }, '最少工具数阈值'),
            createElement('div', { className: 'kt-r-switch-desc' }, '全局挂载工具数达到该值才视为重型 MCP 并提示询问')),
          createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flex: 'none' } },
            createElement('input', {
              type: 'number',
              inputMode: 'numeric',
              min: 1,
              max: 10000,
              className: 'kt-r-input kt-r-input-num',
              value: draft,
              disabled: props.disabled === true,
              'aria-label': '最少工具数阈值',
              'data-kt-cg-min-tools': '',
              onFocus: function () { focusedRef.current = true },
              onBlur: function () { focusedRef.current = false; commit() },
              onChange: function (e) { setDraft(e && e.target ? String(e.target.value) : '') },
              onKeyDown: function (e) {
                if (e.key === 'Enter' && e.target && typeof e.target.blur === 'function') e.target.blur()
              },
            }),
            createElement('span', { className: 'kt-r-input-suffix' }, '个工具')))
      }

      function ContextGuardIdleUnloadRow(props) {
        var rawValue = Number(props.value)
        var valueProp = isFinite(rawValue) && rawValue >= 0 ? Math.floor(rawValue) : 30
        var draftPair = useState(String(valueProp))
        var draft = draftPair[0]
        var setDraft = draftPair[1]
        var focusedRef = useRef(false)
        useEffect(function () {
          if (!focusedRef.current) setDraft(String(valueProp))
        }, [valueProp])
        function commit() {
          var n = Number(String(draft).trim())
          if (!isFinite(n) || n < 0) {
            setDraft(String(valueProp))
            return
          }
          n = Math.min(100000, Math.floor(n))
          setDraft(String(n))
          if (n !== valueProp) props.onSave(n)
        }
        return createElement('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap', paddingTop: '4px' } },
          createElement('div', { style: { minWidth: 0 } },
            createElement('div', { className: 'kt-r-switch-title' }, '闲置自动卸载（分钟）'),
            createElement('div', { className: 'kt-r-switch-desc' }, '按需挂载的工具超过该时长未用会自动断开连接；0 表示不自动卸载')),
          createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flex: 'none' } },
            createElement('input', {
              type: 'number',
              inputMode: 'numeric',
              min: 0,
              max: 100000,
              className: 'kt-r-input kt-r-input-num',
              value: draft,
              disabled: props.disabled === true,
              'aria-label': '闲置自动卸载（分钟）',
              'data-kt-cg-idle-unload': '',
              onFocus: function () { focusedRef.current = true },
              onBlur: function () { focusedRef.current = false; commit() },
              onChange: function (e) { setDraft(e && e.target ? String(e.target.value) : '') },
              onKeyDown: function (e) {
                if (e.key === 'Enter' && e.target && typeof e.target.blur === 'function') e.target.blur()
              },
            }),
            createElement('span', { className: 'kt-r-input-suffix' }, '分钟')))
      }

      function ContextGuardServerCard(props) {
        var s = props.server
        var triggers = Array.isArray(s.triggers) ? s.triggers : []
        var triggersKey = triggers.join(',')
        var draftPair = useState(triggersKey)
        var triggersDraft = draftPair[0]
        var setTriggersDraft = draftPair[1]
        useEffect(function () { setTriggersDraft(triggersKey) }, [triggersKey])

        var mode = s.mode === 'keep' || s.mode === 'auto' ? s.mode : 'ask'
        var modeLabel = mode === 'keep' ? '全局每次加载' : mode === 'auto' ? '按需自动加载' : '待确认'
        var badgeTone = mode === 'auto' ? 'accent' : mode === 'keep' ? 'good' : 'warn'
        var disabled = props.anyBusy === true
        var unloadedAuto = s.mode === 'auto' && !s.activeForSession
        var toolText = (Number(s.toolCount) || 0) + ' 个工具 · 约 ' + formatTokenCount(s.estimatedTokens) + ' token'
        if (unloadedAuto) {
          toolText = '当前未加载（不占上下文）'
          if (Number(s.knownToolCount) > 0) {
            toolText += ' · 挂载后约 ' + Number(s.knownToolCount) + ' 个工具'
          } else if (Number(s.estimatedTokens) > 0) {
            toolText += ' · 约 ' + formatTokenCount(s.estimatedTokens) + ' token'
          }
        }
        var subText = toolText
          + (s.source ? ' · 来源：' + s.source : '')
          + (s.managedInPatch === true && !unloadedAuto ? ' · 已从全局撤下托管' : '')
        var mountedCount = Number(s.mountedSessionsCount)
        var subtitle = isFinite(mountedCount) && mountedCount > 0
          ? [subText + ' ', createElement('span', { key: 'mounted-badge', className: 'kt-r-badge kt-r-badge-accent' }, Math.floor(mountedCount) + ' 个对话挂载中')]
          : subText
        var runtimeOnly = s.canManage === false || (!s.hasStoredConfig && s.source === '运行时挂载')

        function saveTriggers() {
          var next = parseContextGuardTriggers(triggersDraft)
          var cur = triggers.map(function (t) { return String(t).toLowerCase() })
          if (next.join(',') !== cur.join(',')) {
            props.onAction(s.serverName + ':triggers', { action: 'setTriggers', server: s.serverName, triggers: next })
          }
        }

        return createElement(KtCard, {
          title: s.displayName || s.serverName,
          subtitle: subtitle,
          icon: 'layers',
          iconTone: mode === 'auto' ? 'accent' : mode === 'ask' ? 'warn' : 'neutral',
          right: createElement(KtBadge, { tone: badgeTone }, modeLabel),
        },
          createElement('div', { className: 'kt-r-chip-row', role: 'group', 'aria-label': (s.displayName || s.serverName) + ' 加载方式', style: { flexWrap: 'wrap' } },
            createElement(KtBtn, {
              size: 'sm', variant: mode === 'keep' ? 'primary' : 'outline', disabled: disabled,
              'data-kt-cg-mode': 'keep',
              onClick: function () { if (mode !== 'keep') props.onAction(s.serverName + ':keep', { action: 'setMode', server: s.serverName, mode: 'keep' }) },
            }, '全局每次加载'),
            createElement(KtBtn, {
              size: 'sm', variant: mode === 'auto' ? 'primary' : 'outline', disabled: disabled || s.canManage === false,
              'data-kt-cg-mode': 'auto',
              onClick: function () { if (mode !== 'auto' && s.canManage !== false) props.onAction(s.serverName + ':auto', { action: 'setMode', server: s.serverName, mode: 'auto' }) },
            }, '按需自动加载（推荐）'),
            createElement(KtBtn, {
              size: 'sm', variant: mode === 'ask' ? 'primary' : 'outline', disabled: disabled,
              'data-kt-cg-mode': 'ask',
              onClick: function () { if (mode !== 'ask') props.onAction(s.serverName + ':ask', { action: 'setMode', server: s.serverName, mode: 'ask' }) },
            }, '待确认')),
          runtimeOnly
            ? createElement('div', { className: 'kt-r-switch-desc' }, '由其它插件运行时挂载，需在来源插件中管理')
            : null,
          mode === 'auto' ? createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', minWidth: 0 } },
            createElement('label', { style: { fontSize: '12px', color: 'var(--kt-r-text-muted)' } }, '触发关键词（逗号分隔）'),
            createElement('div', { style: { display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' } },
              createElement('input', {
                type: 'text',
                className: 'kt-r-input',
                style: { flex: '1 1 200px', minWidth: 0 },
                value: triggersDraft,
                disabled: disabled,
                placeholder: '如 figma, figma.com',
                'aria-label': (s.displayName || s.serverName) + ' 触发关键词',
                onChange: function (e) { setTriggersDraft(e && e.target ? String(e.target.value) : '') },
                onBlur: saveTriggers,
                onKeyDown: function (e) {
                  if (e.key === 'Enter' && e.target && typeof e.target.blur === 'function') e.target.blur()
                },
              }),
              createElement(KtBtn, { size: 'sm', variant: 'outline', disabled: disabled, onClick: saveTriggers }, '保存触发词')),
            createElement('div', { className: 'kt-r-switch-desc' },
              '平时不启动连接、不注册工具；提到触发词或模型调用加载工具时，只挂进当前对话。对话结束或闲置超时自动断开。')) : null)
      }

      function ContextGuardSettingsPanel(props) {
        var data = props.data
        var busyPair = useState(null)
        var busy = busyPair[0]
        var setBusy = busyPair[1]
        var errPair = useState(null)
        var err = errPair[0]
        var setErr = errPair[1]

        function applyGet() {
          return contextGuardGetSnapshot().then(function (out) {
            if (out.ok && out.data && typeof out.data === 'object') {
              props.onData(out.data)
              return true
            }
            setErr(out.error || '读取上下文守护配置失败')
            return false
          })
        }

        useEffect(function () {
          var cancelled = false
          void contextGuardGetSnapshot().then(function (out) {
            if (cancelled) return
            if (out.ok && out.data && typeof out.data === 'object') props.onData(out.data)
            else setErr(out.error || '读取上下文守护配置失败')
          })
          return function () { cancelled = true }
        }, [props.onData])

        function runGuardAction(key, body, okText) {
          if (busy) return
          setBusy(key)
          setErr(null)
          void contextGuardActionSnapshot(body).then(function (out) {
            setBusy(null)
            if (out.ok && out.data && typeof out.data === 'object') {
              props.onData(out.data)
              if (okText && typeof props.notify === 'function') props.notify(okText, { kind: 'ok' })
            } else {
              setErr(out.error || '保存失败，请稍后重试')
            }
          })
        }

        if (!data) {
          return createElement('div', { className: 'kt-r-panel', 'data-kt-cg-panel': '' },
            err ? createElement(KtNotice, { kind: 'error', text: err, onDismiss: function () { setErr(null) } }) : null,
            createElement(KtCard, { title: '上下文守护', icon: 'shield' },
              createElement('p', { className: 'kt-r-card-sub', style: { margin: 0 } }, err ? '暂时无法读取配置。' : '正在读取上下文守护配置…'),
              createElement('div', null,
                createElement(KtBtn, { size: 'sm', variant: 'outline', onClick: function () { setErr(null); void applyGet() } }, '重新加载'))))
        }

        var servers = Array.isArray(data.servers) ? data.servers : []
        var defaultMode = data.defaultMode === 'keep' || data.defaultMode === 'ask' ? data.defaultMode : 'auto'
        return createElement('div', { className: 'kt-r-panel', 'data-kt-cg-panel': '' },
          err ? createElement(KtNotice, { kind: 'error', text: err, onDismiss: function () { setErr(null) } }) : null,
          createElement(KtCard, {
            title: '上下文守护',
            subtitle: '把重型全局 MCP 撤下全局加载，平时不连接、不占工具列表；用到时才挂进当前对话',
            icon: 'shield',
            iconTone: data.enabled !== false ? 'accent' : 'neutral',
          },
            createElement(KtSwitchRow, {
              label: '上下文守护总开关',
              description: '关闭后不再自动收编全局 MCP 或挂载按需工具',
              checked: data.enabled !== false,
              disabled: busy !== null,
              fieldKey: 'cg-enabled',
              onChange: function (next) { runGuardAction('settings:enabled', { action: 'setSettings', enabled: next }, '已保存总开关') },
            }),
            createElement('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap', paddingTop: '4px' } },
              createElement('div', { style: { minWidth: 0 } },
                createElement('div', { className: 'kt-r-switch-title' }, '默认行为'),
                createElement('div', { className: 'kt-r-switch-desc' }, '未单独改过的 MCP 按此处理')),
              createElement('div', { role: 'group', 'aria-label': '默认行为', style: { display: 'flex', alignItems: 'center', gap: '6px', flex: 'none', flexWrap: 'wrap' } },
                [
                  { value: 'auto', label: '按需自动加载（默认）' },
                  { value: 'keep', label: '每次全局加载' },
                  { value: 'ask', label: '询问后再定' },
                ].map(function (opt) {
                  var selected = defaultMode === opt.value
                  return createElement(KtBtn, {
                    key: opt.value,
                    size: 'sm',
                    variant: selected ? 'primary' : 'outline',
                    disabled: busy !== null || selected,
                    'aria-pressed': selected,
                    'data-kt-cg-default-mode': opt.value,
                    onClick: function () {
                      if (defaultMode !== opt.value) runGuardAction('settings:defaultMode', { action: 'setSettings', defaultMode: opt.value }, '已保存默认行为')
                    },
                  }, opt.label)
                }))),
            createElement(KtSwitchRow, {
              label: '在对话中询问全局挂载是否正常',
              description: '在输入框上方显示轻量确认条，不阻塞输入',
              checked: data.askOnSession !== false,
              disabled: busy !== null,
              fieldKey: 'cg-ask-on-session',
              onChange: function (next) { runGuardAction('settings:ask', { action: 'setSettings', askOnSession: next }, '已保存提示设置') },
            }),
            createElement(ContextGuardMinToolsRow, {
              value: data.minTools,
              disabled: busy !== null,
              onSave: function (n) { runGuardAction('settings:minTools', { action: 'setSettings', minTools: n }, '已保存工具数阈值') },
            }),
            createElement(ContextGuardIdleUnloadRow, {
              value: data.idleUnloadMinutes,
              disabled: busy !== null,
              onSave: function (n) { runGuardAction('settings:idleUnloadMinutes', { action: 'setSettings', idleUnloadMinutes: n }, '已保存闲置卸载设置') },
            })),
          servers.length === 0
            ? createElement(KtCard, { title: '未检测到全局 MCP 服务' },
                createElement('p', { className: 'kt-r-card-sub', style: { margin: 0 } }, '当前没有扫描到需要管理的全局挂载 MCP 服务。'))
            : servers.map(function (s) {
                return createElement(ContextGuardServerCard, {
                  key: s.serverName,
                  server: s,
                  anyBusy: busy !== null,
                  onAction: function (key, body) { runGuardAction(key, body, '已更新「' + (s.displayName || s.serverName) + '」配置') },
                })
              }))
      }

      function policyToRaw(policy) {
        var p = policy || {}
        var raw = {}
        Object.keys(TIDY_FIELD_META).forEach(function (key) {
          raw[key] = TIDY_FIELD_META[key].bool ? p[key] === true : (p[key] === undefined || p[key] === null ? '' : String(p[key]))
        })
        return raw
      }

      function TidySettingsSection() {
        var tabs = [
          { id: 'compact', label: '智能压缩', icon: 'layers' },
          { id: 'tidy', label: '会话整理', icon: 'sliders' },
          { id: 'trash', label: '回收站', icon: 'trash' },
          { id: 'context', label: '上下文守护', icon: 'shield' },
        ]
        var tabPair = useState('compact')
        var tab = tabPair[0]
        var setTab = tabPair[1]
        var tabsOrder = tabs.map(function (t) { return t.id })
        var selectedIndex = Math.max(0, tabsOrder.indexOf(tab))
        var tabsBarRef = useRef(null)
        var tabsIndRef = useRef(null)
        var prevTabIndexRef = useRef(null)
        var viaKeyboardRef = useRef(false)
        var dataPair = useState(null)
        var data = dataPair[0]
        var setData = dataPair[1]
        var compactPair = useState(null)
        var compactCfg = compactPair[0]
        var setCompactCfg = compactPair[1]
        var contextGuardPair = useState(null)
        var contextGuardData = contextGuardPair[0]
        var setContextGuardData = contextGuardPair[1]
        var loadErrorPair = useState(null)
        var loadError = loadErrorPair[0]
        var setLoadError = loadErrorPair[1]
        var errorPair = useState(null)
        var error = errorPair[0]
        var setError = errorPair[1]
        var messagePair = useState(null)
        var message = messagePair[0]
        var setMessage = messagePair[1]
        var pendingPair = useState({})
        var pendingMap = pendingPair[0]
        var setPendingMap = pendingPair[1]
        var toastPair = useState(null)
        var toast = toastPair[0]
        var setToast = toastPair[1]
        var toastSeqRef = useRef(0)

        // 压缩阈值草稿
        var thresholdDraftPair = useState('')
        var thresholdDraft = thresholdDraftPair[0]
        var setThresholdDraft = thresholdDraftPair[1]
        var thresholdFieldErrPair = useState(null)
        var thresholdFieldErr = thresholdFieldErrPair[0]
        var setThresholdFieldErr = thresholdFieldErrPair[1]
        var sliderPreviewPair = useState(null)
        var sliderPreview = sliderPreviewPair[0]
        var setSliderPreview = sliderPreviewPair[1]
        var thresholdSavedPair = useState(false)
        var thresholdSaved = thresholdSavedPair[0]
        var setThresholdSaved = thresholdSavedPair[1]
        var thresholdInputFocusedRef = useRef(false)
        var sliderTimerRef = useRef(null)
        var thresholdFlashTimerRef = useRef(null)

        // 保留要求文档编辑器
        var preserveEditPair = useState(false)
        var preserveEditing = preserveEditPair[0]
        var setPreserveEditing = preserveEditPair[1]
        var preserveDraftPair = useState('')
        var preserveDraft = preserveDraftPair[0]
        var setPreserveDraft = preserveDraftPair[1]
        var preserveErrPair = useState(null)
        var preserveErr = preserveErrPair[0]
        var setPreserveErr = preserveErrPair[1]
        var copiedPair = useState(false)
        var copied = copiedPair[0]
        var setCopied = copiedPair[1]
        var preserveTextareaRef = useRef(null)
        var copyTimerRef = useRef(null)

        // 全局整理策略草稿
        var policyRawPair = useState(null)
        var policyRaw = policyRawPair[0]
        var setPolicyRaw = policyRawPair[1]
        var policyErrsPair = useState({})
        var policyErrors = policyErrsPair[0]
        var setPolicyErrors = policyErrsPair[1]
        var advancedOpenPair = useState(false)
        var advancedOpen = advancedOpenPair[0]
        var setAdvancedOpen = advancedOpenPair[1]

        // 弹窗与工作区覆盖
        var confirmPair = useState(null)
        var confirmState = confirmPair[0]
        var setConfirm = confirmPair[1]
        var confirmErrPair = useState(null)
        var confirmErr = confirmErrPair[0]
        var setConfirmErr = confirmErrPair[1]
        var wsEditPair = useState(null)
        var wsEdit = wsEditPair[0]
        var setWsEdit = wsEditPair[1]
        var wsSaveErrPair = useState(null)
        var wsSaveErr = wsSaveErrPair[0]
        var setWsSaveErr = wsSaveErrPair[1]
        var wsErrPair = useState({})
        var wsErrors = wsErrPair[0]
        var setWsErrors = wsErrPair[1]
        var wsExpandPair = useState(false)
        var wsExpand = wsExpandPair[0]
        var setWsExpand = wsExpandPair[1]
        var protectedExpandPair = useState(false)
        var protectedExpand = protectedExpandPair[0]
        var setProtectedExpand = protectedExpandPair[1]
        var trashExpandPair = useState(false)
        var trashExpand = trashExpandPair[0]
        var setTrashExpand = trashExpandPair[1]
        var auditExpandPair = useState(false)
        var auditExpand = auditExpandPair[0]
        var setAuditExpand = auditExpandPair[1]
        var rootRef = useRef(null)
        var lastConfirmRef = useRef(null)
        var lastWsRef = useRef(null)
        var titlesInFlightRef = useRef(new Set())

        useEffect(function () {
          return function () {
            if (sliderTimerRef.current) clearTimeout(sliderTimerRef.current)
            if (thresholdFlashTimerRef.current) clearTimeout(thresholdFlashTimerRef.current)
            if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
          }
        }, [])

        // Tab 指示器 FLIP：从屏幕上的实时位置平滑滑向目标，支持中途打断与弹性拉伸
        useLayoutEffect(function () {
          var bar = tabsBarRef.current
          var ind = tabsIndRef.current
          if (!bar || !ind) return undefined
          var btn = bar.querySelector('#kt-r-tab-' + tab)
          if (!btn) return undefined
          function liveX() {
            try {
              var cs = getComputedStyle(ind).transform
              if (cs && cs !== 'none') return new DOMMatrix(cs).m41
            } catch { /* fallback */ }
            return null
          }
          function syncStatic() {
            var tW = btn.offsetWidth
            var tX = btn.offsetLeft
            if (ind.style.width !== tW + 'px') ind.style.width = tW + 'px'
            var hasRunning = false
            if (typeof ind.getAnimations === 'function') {
              hasRunning = ind.getAnimations().some(function (a) { return a.playState === 'running' || a.playState === 'pending' })
            }
            if (!hasRunning) ind.style.transform = 'translate3d(' + tX + 'px, 0, 0)'
          }
          function place(animate) {
            var targetX = btn.offsetLeft
            var targetW = btn.offsetWidth
            var curX = liveX()
            if (curX === null) curX = targetX
            ind.style.width = targetW + 'px'
            ind.style.transform = 'translate3d(' + targetX + 'px, 0, 0)'
            if (typeof ind.getAnimations === 'function') ind.getAnimations().forEach(function (a) { try { a.cancel() } catch { /* noop */ } })
            if (!animate || typeof ind.animate !== 'function') return
            var dx = targetX - curX
            if (Math.abs(dx) < 0.5) return
            var midX = curX + dx * 0.72
            var overX = targetX + dx * 0.09
            var stretch = 1 + Math.min(0.24, Math.abs(dx) / 520)
            try {
              var anim = ind.animate([
                { transform: 'translate3d(' + curX + 'px, 0, 0) scaleX(1)', offset: 0 },
                { transform: 'translate3d(' + midX + 'px, 0, 0) scaleX(' + stretch.toFixed(3) + ')', offset: 0.42 },
                { transform: 'translate3d(' + overX + 'px, 0, 0) scaleX(0.97)', offset: 0.78 },
                { transform: 'translate3d(' + targetX + 'px, 0, 0) scaleX(1)', offset: 1 },
              ], { duration: 380, easing: 'cubic-bezier(0.22, 0.9, 0.26, 1)' })
              anim.finished.then(function () { try { anim.cancel() } catch { /* noop */ } }).catch(function () {})
            } catch { /* noop */ }
          }
          var shouldAnimate = prevTabIndexRef.current !== null && prevTabIndexRef.current !== tab
          prevTabIndexRef.current = tab
          place(shouldAnimate)
          if (typeof ResizeObserver === 'function') {
            var ro = new ResizeObserver(function () { syncStatic() })
            ro.observe(bar)
            return function () { ro.disconnect() }
          }
          return undefined
        }, [tab])

        // 首次打开设置页：一次性 8px 上浮渐入（不阻塞交互、后续重渲染不重放）
        useLayoutEffect(function () {
          if (!rootRef.current || typeof rootRef.current.querySelectorAll !== 'function') return
          var cards = Array.prototype.slice.call(rootRef.current.querySelectorAll('.kt-r-card')).slice(0, 6)
          var delays = [0, 45, 90, 125, 155, 180]
          cards.forEach(function (el, i) {
            if (typeof el.animate !== 'function') return
            try {
              var anim = el.animate([
                { opacity: 0, transform: 'translate3d(0, 8px, 0)' },
                { opacity: 1, transform: 'translate3d(0, 0, 0)' },
              ], { duration: 280, delay: delays[i] || 150, easing: KT_EASE_OUT, fill: 'backwards' })
              anim.finished.then(function () { try { anim.cancel() } catch { /* noop */ } }).catch(function () {})
            } catch { /* noop */ }
          })
        }, [])

        function isPending(key) { return pendingMap[key] === true }

        function runWithPending(key, fn) {
          if (pendingMap[key]) return Promise.resolve(null)
          setPendingMap(function (cur) { var next = Object.assign({}, cur); next[key] = true; return next })
          return Promise.resolve().then(fn).then(function (value) {
            setPendingMap(function (cur) { var next = Object.assign({}, cur); delete next[key]; return next })
            return value
          }, function (err) {
            setPendingMap(function (cur) { var next = Object.assign({}, cur); delete next[key]; return next })
            throw err
          })
        }

        function notify(text, opts) {
          var o = opts || {}
          if (uiPrimitives && typeof uiPrimitives.Toast === 'function') {
            toastSeqRef.current += 1
            setToast({
              id: toastSeqRef.current,
              text: text,
              kind: o.kind || 'ok',
              actionLabel: o.actionLabel,
              onAction: o.onAction,
              holdMs: o.holdMs || (o.actionLabel ? 8000 : 3400),
            })
          } else {
            showToast(o.kind === 'error' ? 'error' : 'ok', text)
          }
        }

        function applyCompactPayload(payload) {
          if (!payload || typeof payload !== 'object') return
          setCompactCfg(function (prev) { return Object.assign({}, prev || {}, payload) })
          if (!thresholdInputFocusedRef.current && payload.thresholdPercent !== undefined) {
            var p = Number(payload.thresholdPercent) > 0 ? String(payload.thresholdPercent) : ''
            setThresholdDraft(p)
          }
        }

        function flashThresholdSaved() {
          setThresholdSaved(true)
          if (thresholdFlashTimerRef.current) clearTimeout(thresholdFlashTimerRef.current)
          thresholdFlashTimerRef.current = setTimeout(function () { setThresholdSaved(false) }, 1800)
        }

        function refreshCompact() {
          return callTidy('tidyCall', [JSON.stringify({ op: 'compactSettingsGet' })]).then(function (raw) {
            var out = parseTidyInner(raw)
            if (out.ok && out.data) applyCompactPayload(out.data)
            return out
          }, function () { return { ok: false } })
        }

        function refreshContextGuard() {
          return contextGuardGetSnapshot().then(function (out) {
            if (out.ok && out.data && typeof out.data === 'object') setContextGuardData(out.data)
            return out
          })
        }

        /** 标题异步补全：跳过在途 id；按 100 个分片并发请求，单片成功即合并，失败静默且释放该片 id。 */
        function requestTitles(requests) {
          var list = Array.isArray(requests) ? requests : []
          var wanted = []
          for (var i = 0; i < list.length; i++) {
            var item = list[i]
            var id = typeof item === 'string' ? item : (item && typeof item.id === 'string' ? item.id : '')
            if (id === '' || titlesInFlightRef.current.has(id)) continue
            titlesInFlightRef.current.add(id)
            wanted.push(item)
          }
          if (wanted.length === 0) return
          var chunks = chunkTitleRequests(wanted, 100)
          chunks.forEach(function (chunk) {
            function release() {
              for (var j = 0; j < chunk.length; j++) {
                var entry = chunk[j]
                titlesInFlightRef.current.delete(typeof entry === 'string' ? entry : entry.id)
              }
            }
            callTidy('tidyCall', [JSON.stringify({ op: 'titles', requests: chunk })]).then(function (raw) {
              release()
              var out = parseTidyInner(raw)
              if (!out.ok || !out.data || typeof out.data.titles !== 'object' || out.data.titles === null) return
              var incoming = out.data.titles
              setData(function (current) {
                if (!current || typeof current !== 'object') return current
                return Object.assign({}, current, { titles: mergeTitles(current.titles, incoming) })
              })
            }, function () {
              release()
            })
          })
        }

        function refresh() {
          return callTidy('tidyGet', []).then(function (raw) {
            var out = parseTidyInner(raw)
            if (!out.ok) {
              setLoadError(out.error)
              return false
            }
            var next = out.data || {}
            setLoadError(null)
            setData(next)
            // 标题不随快照同步读取：先渲染，再后台补全（不 await、不进 pending 状态）。
            // next.titleRequests 可能被快照截断，额外带上回收站全部 sessionId（requestTitles 内按 id 去重）。
            var titleReqs = Array.isArray(next.titleRequests) ? next.titleRequests.slice() : []
            var trashList = Array.isArray(next.trash) ? next.trash : []
            for (var ti = 0; ti < trashList.length; ti++) {
              var trashSessionId = trashList[ti] && trashList[ti].sessionId
              if (typeof trashSessionId === 'string' && trashSessionId !== '') titleReqs.push(trashSessionId)
            }
            requestTitles(titleReqs)
            if (next.state && next.state.global) {
              setPolicyRaw(policyToRaw(next.state.global))
              setPolicyErrors({})
            }
            return true
          }, function (caught) {
            setLoadError(formatRemoteError(caught))
            return false
          })
        }

        useEffect(function () {
          void refresh()
          void refreshCompact()
          void refreshContextGuard()
        }, [])

        function selectCompactMode(replaceNative) {
          if (!compactCfg || compactCfg.replaceNative === replaceNative || isPending('compact-mode')) return
          setError(null)
          setMessage(null)
          void runWithPending('compact-mode', function () {
            return callTidy('tidyCall', [JSON.stringify({ op: 'compactSettingsSet', replaceNative: replaceNative })]).then(function (raw) {
              var out = parseTidyInner(raw)
              if (!out.ok) { setError(out.error); return }
              applyCompactPayload(out.data)
              notify(replaceNative ? '已启用 KT 交接文档压缩，立即生效' : '已恢复 DSH 原生摘要压缩', { kind: 'ok' })
            }, function (caught) { setError(formatRemoteError(caught)) })
          })
        }

        function toggleCompactFlag(key, next) {
          if (isPending(key)) return
          setError(null)
          var previousVal = compactCfg ? compactCfg[key] : undefined
          setCompactCfg(function (prev) { if (!prev) return prev; var copy = Object.assign({}, prev); copy[key] = next; return copy })
          void runWithPending(key, function () {
            var body = { op: 'compactSettingsSet' }
            body[key] = next
            return callTidy('tidyCall', [JSON.stringify(body)]).then(function (raw) {
              var out = parseTidyInner(raw)
              if (!out.ok) { setCompactCfg(function (prev) { if (!prev) return prev; var copy = Object.assign({}, prev); copy[key] = previousVal; return copy }); setError(out.error); notify(out.error, { kind: 'error' }); return }
              applyCompactPayload(out.data)
              var labels = { handoffEnabled: '对话交接', handoffAutoOpen: '交接后自动打开', handoffDialogPrebuild: '打开弹窗预写摘要' }
              notify('已' + (next ? '开启' : '关闭') + (labels[key] || '设置'), { kind: 'ok' })
            }, function (caught) { setCompactCfg(function (prev) { if (!prev) return prev; var copy = Object.assign({}, prev); copy[key] = previousVal; return copy }); setError(formatRemoteError(caught)); notify(formatRemoteError(caught), { kind: 'error' }) })
          })
        }

        function commitThreshold(rawText) {
          if (sliderTimerRef.current) { clearTimeout(sliderTimerRef.current); sliderTimerRef.current = null }
          var parsed = parseCompactThreshold(rawText)
          if (!parsed.ok) {
            setThresholdFieldErr(parsed.error)
            return Promise.resolve(false)
          }
          setThresholdFieldErr(null)
          if (compactCfg && parsed.percent === (compactCfg.thresholdPercent || 0)) {
            if (!thresholdInputFocusedRef.current) setThresholdDraft(parsed.percent > 0 ? String(parsed.percent) : '')
            return Promise.resolve(true)
          }
          return runWithPending('threshold', function () {
            return callTidy('tidyCall', [JSON.stringify({ op: 'compactSettingsSet', thresholdPercent: parsed.percent })]).then(function (raw) {
              var out = parseTidyInner(raw)
              if (!out.ok) { setThresholdFieldErr(out.error); return false }
              applyCompactPayload(out.data)
              flashThresholdSaved()
              return true
            }, function (caught) { setThresholdFieldErr(formatRemoteError(caught)); return false })
          })
        }

        function onSliderInput(nextVal) {
          var v = Number(nextVal)
          setSliderPreview(v)
          setThresholdFieldErr(null)
          if (!thresholdInputFocusedRef.current) setThresholdDraft(String(v))
          if (sliderTimerRef.current) clearTimeout(sliderTimerRef.current)
          sliderTimerRef.current = setTimeout(function () {
            sliderTimerRef.current = null
            setSliderPreview(null)
            void commitThreshold(String(v))
          }, 550)
        }

        function commitSliderNow() {
          if (sliderPreview === null) return
          if (sliderTimerRef.current) { clearTimeout(sliderTimerRef.current); sliderTimerRef.current = null }
          var v = sliderPreview
          setSliderPreview(null)
          void commitThreshold(String(v))
        }

        function openPreserveEditor(seedText) {
          var current = typeof preserveDraft === 'string' && preserveEditing ? preserveDraft : (compactCfg && typeof compactCfg.preserveContent === 'string' ? compactCfg.preserveContent : '')
          var nextText = current
          if (typeof seedText === 'string' && seedText !== '') {
            if (current.indexOf(seedText.trim()) !== -1) {
              nextText = current
            } else {
              nextText = current.trim() === '' ? seedText : (current.replace(/\s+$/u, '') + '\n' + seedText)
            }
          } else if (!preserveEditing) {
            nextText = current
          }
          setPreserveDraft(nextText)
          setPreserveErr(null)
          setPreserveEditing(true)
          setTimeout(function () { if (preserveTextareaRef.current) preserveTextareaRef.current.focus() }, 30)
        }

        function savePreserveDoc(text) {
          setPreserveErr(null)
          void runWithPending('preserve-doc', function () {
            return callTidy('tidyCall', [JSON.stringify({ op: 'preserveDocSet', content: text })]).then(function (raw) {
              var out = parseTidyInner(raw)
              if (!out.ok) { setPreserveErr(out.error); notify(out.error, { kind: 'error' }); return }
              applyCompactPayload(out.data)
              setPreserveEditing(false)
              setConfirm(function (cur) { return cur && cur.kind === 'clearPreserve' ? null : cur })
              notify(text.trim() === '' ? '已移除自定义保留要求' : '保留要求已保存，之后每次压缩自动追加', { kind: 'ok' })
            }, function (caught) { setPreserveErr(formatRemoteError(caught)); notify(formatRemoteError(caught), { kind: 'error' }) })
          })
        }

        function copyPreservePath() {
          if (!compactCfg || !compactCfg.preservePath) return
          var p = compactCfg.preservePath
          if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            navigator.clipboard.writeText(p).then(function () {
              setCopied(true)
              if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
              copyTimerRef.current = setTimeout(function () { setCopied(false) }, 1800)
            }, function () { notify('复制失败，请手动选择路径复制', { kind: 'warn' }) })
          }
        }

        function startPreserveAgent() {
          var prompt = buildPreserveAgentPrompt(compactCfg ? compactCfg.preservePath : '')
          runtime.startSessionWithDraft(prompt)
        }

        function updatePolicyRaw(key, value) {
          setPolicyRaw(function (cur) { var next = Object.assign({}, cur || {}); next[key] = value; return next })
          setPolicyErrors(function (cur) { if (!cur || !cur[key]) return cur || {}; var next = Object.assign({}, cur); delete next[key]; return next })
        }

        function saveGlobalPolicy(overridePolicy, opts) {
          var o = opts || {}
          var target = overridePolicy
          if (!target) {
            var res = validateTidyPolicyDraft(policyRaw || {})
            if (!res.ok) {
              setPolicyErrors(res.errors)
              setAdvancedOpen(true)
              setError('策略参数有误，请检查标红的输入框（当前输入已保留）')
              setTimeout(function () {
                if (!rootRef.current || typeof rootRef.current.querySelector !== 'function') return
                var firstKey = Object.keys(res.errors)[0]
                var el = rootRef.current.querySelector('[data-kt-rewind-tidy-field="' + firstKey + '"]')
                if (el && typeof el.focus === 'function') el.focus()
              }, 30)
              return Promise.resolve(false)
            }
            setPolicyErrors({})
            target = res.policy
            if (data && data.state && data.state.global && isSamePolicy(target, data.state.global)) {
              notify('当前策略已是最新，无需重复保存', { kind: 'ok' })
              return Promise.resolve(true)
            }
          }
          setError(null)
          setMessage(null)
          return runWithPending(o.pendingKey || 'global-save', function () {
            return callTidy('tidySavePolicy', [JSON.stringify({ global: target })]).then(function (raw) {
              var out = parseTidyInner(raw)
              if (!out.ok) { setError(out.error); notify(out.error, { kind: 'error' }); return false }
              return refresh().then(function () {
                if (!target || !overridePolicy) {
                  // refresh 已把服务端策略写回 policyRaw
                } else {
                  setPolicyRaw(policyToRaw(target))
                }
                setMessage(null)
                if (o.toastText) {
                  notify(o.toastText, o.undoPolicy ? {
                    kind: 'ok',
                    actionLabel: '撤销',
                    holdMs: 8000,
                    onAction: function () {
                      return callTidy('tidySavePolicy', [JSON.stringify({ global: o.undoPolicy })]).then(function (r2) {
                        var out2 = parseTidyInner(r2)
                        if (!out2.ok) { notify(out2.error, { kind: 'error' }); return }
                        return refresh().then(function () { notify('已恢复之前的整理策略', { kind: 'ok' }) })
                      }, function (caught) { notify(formatRemoteError(caught), { kind: 'error' }) })
                    },
                  } : { kind: 'ok' })
                } else {
                  notify('整理策略已保存并生效', { kind: 'ok' })
                }
                return true
              })
            }, function (caught) { setError(formatRemoteError(caught)); notify(formatRemoteError(caught), { kind: 'error' }); return false })
          })
        }

        function applyPreset(preset) {
          if (!data || !data.state || !data.state.global) return
          var previous = Object.assign({}, data.state.global)
          if (matchTidyPreset(data.state.global) === preset.id && policyRaw && isSamePolicy(validateTidyPolicyDraft(policyRaw).policy, preset.policy)) {
            notify('当前已是「' + preset.label + '」策略', { kind: 'ok' })
            return
          }
          void saveGlobalPolicy(Object.assign({}, preset.policy), {
            pendingKey: 'preset-' + preset.id,
            toastText: '已应用「' + preset.label + '」策略',
            undoPolicy: previous,
          })
        }

        function openWorkspaceEditor(workspace) {
          if (!data || !data.state) return
          var effective = effectivePolicyFor(data.state, workspace.id)
          setWsErrors({})
          setWsSaveErr(null)
          setError(null)
          setWsEdit({
            workspaceId: workspace.id,
            title: workspace.title || workspace.path || shortIdText(workspace.id),
            raw: policyToRaw(effective),
            wasOverridden: !!(data.state.workspaces && data.state.workspaces[workspace.id]),
          })
        }

        function saveWorkspacePolicy(workspaceId, policyObj) {
          if (!data || !data.state) return Promise.resolve(false)
          var toSave = policyObj
          if (policyObj !== null) {
            var globalPolicy = data.state.global || {}
            var diff = {}
            TIDY_POLICY_KEYS.forEach(function (k) {
              if (policyObj[k] !== globalPolicy[k]) diff[k] = policyObj[k]
            })
            toSave = Object.keys(diff).length > 0 ? diff : null
          }
          return runWithPending('ws-save', function () {
            var payload = { workspaces: {} }
            payload.workspaces[workspaceId] = toSave
            return callTidy('tidySavePolicy', [JSON.stringify(payload)]).then(function (raw) {
              var out = parseTidyInner(raw)
              if (!out.ok) { notify(out.error, { kind: 'error' }); setWsSaveErr(out.error); return false }
              setWsEdit(null)
              setWsSaveErr(null)
              return refresh().then(function () {
                notify(toSave === null ? '已恢复跟随全局规则' : '工作区独立规则已保存', { kind: 'ok' })
                return true
              })
            }, function (caught) { notify(formatRemoteError(caught), { kind: 'error' }); return false })
          })
        }

        function wsTitle(workspaceId) {
          if (!data || !Array.isArray(data.workspaces)) return shortIdText(workspaceId)
          for (var i = 0; i < data.workspaces.length; i++) {
            if (data.workspaces[i].id === workspaceId) return data.workspaces[i].title || data.workspaces[i].path || shortIdText(workspaceId)
          }
          return shortIdText(workspaceId)
        }

        function runTidyOp(body, pendingKey) {
          return runWithPending(pendingKey || ('op-' + body.op), function () {
            return callTidy('tidyCall', [JSON.stringify(body)]).then(function (raw) {
              var out = parseTidyInner(raw)
              if (!out.ok) {
                if (pendingKey === 'confirm') setConfirmErr(out.error)
                setError(out.error)
                notify(out.error, { kind: 'error' })
                return null
              }
              return refresh().then(function () { return out.data || {} }, function () { return out.data || {} })
            }, function (caught) {
              var msg = formatRemoteError(caught)
              if (pendingKey === 'confirm') setConfirmErr(msg)
              setError(msg)
              notify(msg, { kind: 'error' })
              return null
            })
          })
        }

        function undoBatch(kind, items) {
          var ids = (items || []).map(function (x) { return kind === 'restore' ? x.trashId : x.sessionId }).filter(Boolean)
          if (ids.length === 0) return Promise.resolve()
          var errors = []
          var chain = Promise.resolve(0)
          ids.forEach(function (id) {
            chain = chain.then(function (acc) {
              var body = kind === 'restore' ? { op: 'restore', trashId: id } : { op: 'unarchive', sessionId: id }
              return callTidy('tidyCall', [JSON.stringify(body)]).then(function (raw) {
                var out = parseTidyInner(raw)
                if (out.ok) return acc + 1
                if (out.error) errors.push(out.error)
                return acc
              }, function (caught) {
                errors.push(formatRemoteError(caught))
                return acc
              })
            })
          })
          return chain.then(function (okCount) {
            var summary = summarizeBatchOutcome(kind, ids.length, okCount, errors)
            return refresh().then(function () {
              if (summary) notify(summary.message, { kind: summary.ok ? 'ok' : 'error' })
            })
          })
        }

        function forgetContextGuardClosedForTrashIds(trashIds, purgedEntries) {
          var ids = []
          if (Array.isArray(purgedEntries)) {
            purgedEntries.forEach(function (p) { if (p && p.sessionId) ids.push(p.sessionId) })
          }
          if (ids.length === 0) {
            var trash = data && Array.isArray(data.trash) ? data.trash : []
            ;(trashIds || []).forEach(function (tid) {
              for (var i = 0; i < trash.length; i++) {
                if (trash[i] && trash[i].id === tid && trash[i].sessionId) { ids.push(trash[i].sessionId); break }
              }
            })
          }
          ids.forEach(function (sid) { removeContextGuardClosed(sid) })
        }

        function executeConfirmedAction() {
          if (!confirmState) return
          var c = confirmState
          setConfirmErr(null)
          if (c.kind === 'archive') {
            void runTidyOp({ op: 'batchArchive', sessionIds: c.ids }, 'confirm').then(function (result) {
              if (!result) return
              setConfirm(null)
              var archivedList = Array.isArray(result.archived) ? result.archived : []
              var skipped = Array.isArray(result.skipped) ? result.skipped.length : 0
              var ok = isFiniteNumber(result.count) ? result.count : archivedList.length
              notify('已归档 ' + ok + ' 个对话' + (skipped ? '（跳过 ' + skipped + ' 个）' : ''), {
                kind: 'ok',
                actionLabel: archivedList.length > 0 ? '撤销' : undefined,
                onAction: archivedList.length > 0 ? function () { return undoBatch('unarchive', archivedList) } : undefined,
              })
            })
            return
          }
          if (c.kind === 'trash') {
            void runTidyOp({ op: 'batchTrash', sessionIds: c.ids }, 'confirm').then(function (result) {
              if (!result) return
              setConfirm(null)
              var trashedList = Array.isArray(result.trashed) ? result.trashed : []
              var skipped = Array.isArray(result.skipped) ? result.skipped.length : 0
              var ok = isFiniteNumber(result.count) ? result.count : trashedList.length
              notify('已移入回收站 ' + ok + ' 个对话' + (skipped ? '（跳过 ' + skipped + ' 个）' : ''), {
                kind: 'ok',
                actionLabel: trashedList.length > 0 ? '撤销' : undefined,
                onAction: trashedList.length > 0 ? function () { return undoBatch('restore', trashedList) } : undefined,
              })
            })
            return
          }
          if (c.kind === 'purgeExpired') {
            void runTidyOp({ op: 'purgeExpired' }, 'confirm').then(function (result) {
              if (!result) return
              setConfirm(null)
              var n = Array.isArray(result.purged) ? result.purged.length : 0
              forgetContextGuardClosedForTrashIds(c.ids || [], result.purged)
              if (n > 0) notify('已永久清理 ' + n + ' 个到期条目', { kind: 'ok' })
              else notify('未清理任何到期条目，请刷新后重试', { kind: 'error' })
            })
            return
          }
          if (c.kind === 'purgeAll') {
            var chain = Promise.resolve()
            var purged = 0
            var errors = []
            var purgedEntries = []
            c.ids.forEach(function (trashId) {
              chain = chain.then(function () {
                return callTidy('tidyCall', [JSON.stringify({ op: 'purge', trashId: trashId })]).then(function (raw) {
                  var out = parseTidyInner(raw)
                  if (out.ok) {
                    purged += 1
                    if (out.data && Array.isArray(out.data.purged)) purgedEntries = purgedEntries.concat(out.data.purged)
                  } else if (out.error) {
                    errors.push(out.error)
                  }
                }, function (caught) {
                  errors.push(formatRemoteError(caught))
                })
              })
            })
            void runWithPending('confirm', function () {
              return chain.then(function () { return refresh() }).then(function () {
                setConfirm(null)
                forgetContextGuardClosedForTrashIds(c.ids, purgedEntries)
                var summary = summarizeBatchOutcome('purge', c.ids.length, purged, errors)
                if (summary) notify(summary.message, { kind: summary.ok ? 'ok' : 'error' })
              })
            })
            return
          }
          if (c.kind === 'purgeOne') {
            void runTidyOp({ op: 'purge', trashId: c.trashId }, 'confirm').then(function (result) {
              if (!result) return
              setConfirm(null)
              var purgedEntries = Array.isArray(result.purged) ? result.purged : []
              forgetContextGuardClosedForTrashIds([c.trashId], purgedEntries)
              if (purgedEntries.length > 0) notify('已永久删除该条目', { kind: 'ok' })
              else notify('未能删除该条目，请刷新后重试', { kind: 'error' })
            })
          }
        }

        function candidateListView(items) {
          var list = Array.isArray(items) ? items : []
          if (list.length === 0) return null
          var shown = list.slice(0, 100)
          var titles = data && data.titles ? data.titles : {}
          return createElement('div', { className: 'kt-r-preview-list' },
            createElement('div', { className: 'kt-r-row-list' },
              shown.map(function (item) {
                var idle = Number(item.idleDays || 0)
                var idleText = idle >= 1 ? (Math.round(idle * 10) / 10) + ' 天' : '不足 1 天'
                return createElement('div', { key: item.sessionId, className: 'kt-r-item-row' },
                  createElement('div', { className: 'kt-r-item-main' },
                    createElement('span', { className: 'kt-r-icon-tile kt-r-icon-tile-neutral', style: { width: '26px', height: '26px' } }, ktIcon(item.title || titles[item.sessionId] ? 'folder' : 'clock', 13)),
                    createElement('div', { className: 'kt-r-item-text' },
                      createElement('div', { className: 'kt-r-item-title', title: sessionDisplayTitle(item, titles) }, sessionDisplayTitle(item, titles)),
                      createElement('div', { className: 'kt-r-item-meta' }, (item.workspaceId ? wsTitle(item.workspaceId) + ' · ' : '') + '闲置 ' + idleText))),
                  createElement('span', { style: { fontSize: '11.5px', color: 'var(--kt-r-text-muted)', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap', flex: 'none' } }, formatBytesText(item.bytes)))
              })),
            list.length > shown.length ? createElement('div', { className: 'kt-r-item-meta', style: { padding: '6px 0' } }, '… 其余 ' + (list.length - shown.length) + ' 个将一并处理') : null)
        }

        // ---------------- Tab 1：智能压缩 ----------------
        function renderCompactTab() {
          if (!compactCfg) {
            return createElement('div', { className: 'kt-r-card' }, createElement('div', { className: 'kt-r-loading' }, ktSpin(), '正在读取压缩设置…'))
          }
          var replaceOn = compactCfg.replaceNative === true
          var modeBusy = isPending('compact-mode')
          var percent = compactCfg.thresholdPercent || 0
          var baseMeta = compactThresholdMeta(percent)
          var shownMeta = sliderPreview !== null ? compactThresholdMeta(sliderPreview) : baseMeta
          var pctFill = ((shownMeta.sliderValue - 20) / 75) * 100
          var chips = [
            { label: '原生默认', value: 0 },
            { label: '40% 省流', value: 40 },
            { label: '50% 均衡', value: 50 },
            { label: '67% 晚压', value: 67 },
            { label: '80% 极限', value: 80 },
          ]
          var preserveText = typeof compactCfg.preserveContent === 'string' ? compactCfg.preserveContent : ''
          var preserveActive = compactCfg.preserveExists === true && (typeof compactCfg.preserveContent !== 'string' || preserveText.trim() !== '')
          var hasPreserveFile = compactCfg.preserveExists === true
          var thresholdStatus = isPending('threshold')
            ? createElement('span', { className: 'kt-r-badge kt-r-badge-neutral' }, ktSpin(), '保存中…')
            : thresholdSaved
              ? createElement('span', { className: 'kt-r-badge kt-r-badge-good' }, ktIcon('check', 12), '已生效')
              : createElement('span', { className: 'kt-r-badge ' + badgeToneClass(shownMeta.tone === 'warn' ? 'warn' : shownMeta.tone === 'good' ? 'accent' : 'neutral') }, shownMeta.badge)

          return createElement('div', { className: 'kt-r-panel', role: 'tabpanel', id: 'kt-r-panel-compact', 'aria-labelledby': 'kt-r-tab-compact', 'data-kt-r-tabpanel': 'compact' },
            // 卡片 1：压缩引擎
            createElement(KtCard, {
              title: '压缩引擎',
              icon: 'layers',
              iconTone: replaceOn ? 'accent' : 'neutral',
              right: replaceOn ? createElement(KtBadge, { tone: 'accent' }, ktIcon('check', 11), 'KT 接管中') : createElement(KtBadge, { tone: 'neutral' }, 'DSH 原生'),
            },
              createElement('div', { className: 'kt-r-mode-grid', role: 'radiogroup', 'aria-label': '压缩引擎' },
                createElement('button', {
                  type: 'button', role: 'radio', className: 'kt-r-mode-card', 'aria-checked': replaceOn ? 'false' : 'true', 'data-active': replaceOn ? 'false' : 'true',
                  'data-kt-r-engine': 'native', disabled: modeBusy, onClick: function () { selectCompactMode(false) },
                },
                  createElement('div', { className: 'kt-r-mode-top' },
                    createElement('div', { className: 'kt-r-mode-name' }, '原生摘要'),
                    createElement('span', { className: 'kt-r-radio', 'aria-hidden': 'true' })),
                  createElement('div', { className: 'kt-r-mode-desc' }, '使用 DSH 自带摘要提示词，逻辑不变')),
                createElement('button', {
                  type: 'button', role: 'radio', className: 'kt-r-mode-card', 'aria-checked': replaceOn ? 'true' : 'false', 'data-active': replaceOn ? 'true' : 'false',
                  'data-kt-r-engine': 'kt', disabled: modeBusy, onClick: function () { selectCompactMode(true) },
                },
                  createElement('div', { className: 'kt-r-mode-top' },
                    createElement('div', { className: 'kt-r-mode-name' }, 'KT 交接压缩', createElement('span', { className: 'kt-r-badge kt-r-badge-accent', style: { minHeight: '18px', lineHeight: '16px', fontSize: '10.5px' } }, '推荐')),
                    createElement('span', { className: 'kt-r-radio', 'aria-hidden': 'true' })),
                  createElement('div', { className: 'kt-r-mode-desc' }, '按交接指南整理记忆，细节可用 kt_recall 取回'))),
              createElement('div', { className: 'kt-r-fact-row' },
                createElement('span', { style: { color: 'var(--kt-r-text)' } }, replaceOn ? 'KT 摘要已接管以下入口：' : '开启 KT 交接后将接管：'),
                ['自动压缩', '上下文溢出恢复', '/compact'].map(function (t) {
                  return createElement('span', { key: t, className: 'kt-r-fact' }, ktIcon(replaceOn ? 'checkCircle' : 'clock', 12), t)
                }),
                isFiniteNumber(compactCfg.activeEngines) ? createElement('span', { style: { marginLeft: 'auto', fontSize: '11px', color: 'var(--kt-r-text-dim)' }, title: '当前已挂载压缩钩子的引擎实例数' }, '已挂载 ' + compactCfg.activeEngines + ' 个引擎') : null)),

            // 卡片 2：触发时机
            createElement(KtCard, {
              title: '触发时机',
              icon: 'zap',
              iconTone: 'accent',
              right: thresholdStatus,
            },
              createElement('div', { className: 'kt-r-threshold-hero' },
                createElement('div', { style: { minWidth: 0 } },
                  createElement('div', { style: { fontSize: '13px', fontWeight: 600, color: 'var(--kt-r-text-strong)', textWrap: 'balance' } }, shownMeta.headline),
                  createElement('div', { style: { fontSize: '11.5px', color: 'var(--kt-r-text-muted)', marginTop: '3px', lineHeight: '17px' } }, shownMeta.detail)),
                createElement('div', { className: 'kt-r-big-num' }, shownMeta.isNative && sliderPreview === null ? '原生' : shownMeta.sliderValue + '%')),
              createElement('div', { className: 'kt-r-gauge-box' },
                createElement('input', {
                  type: 'range',
                  className: 'kt-r-range',
                  min: 20,
                  max: 95,
                  step: 1,
                  'aria-label': '触发压缩的上下文占比滑块（20%–95%）',
                  'data-kt-rewind-compact-slider': '',
                  'data-native': shownMeta.isNative ? 'true' : 'false',
                  value: shownMeta.sliderValue,
                  style: { '--kt-r-pct': pctFill.toFixed(2) + '%' },
                  onChange: function (event) { onSliderInput(event && event.target ? event.target.value : 50) },
                  onPointerUp: commitSliderNow,
                  onKeyUp: commitSliderNow,
                }),
                createElement('div', { className: 'kt-r-scale', 'aria-hidden': 'true' },
                  ['20%', '40%', '50%', '67%', '80%', '95%'].map(function (t, i) { return createElement('span', { key: i }, t) }))),
              createElement('div', { className: 'kt-r-chip-row', role: 'group', 'aria-label': '快捷触发档位' },
                chips.map(function (chip) {
                  var active = shownMeta.isNative ? chip.value === 0 : shownMeta.percent === chip.value
                  return createElement('button', {
                    key: chip.value,
                    type: 'button',
                    className: 'kt-r-chip',
                    'aria-pressed': active ? 'true' : 'false',
                    disabled: isPending('threshold'),
                    'data-kt-r-threshold-chip': String(chip.value),
                    onClick: function () {
                      setThresholdDraft(chip.value > 0 ? String(chip.value) : '')
                      void commitThreshold(String(chip.value))
                    },
                  }, chip.label)
                })),
              createElement('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: '8px' } },
                createElement('div', { className: 'kt-r-num-inline' },
                  createElement('label', { htmlFor: 'kt-r-threshold-input', style: { fontSize: '12px', color: 'var(--kt-r-text-muted)' } }, '精确设置'),
                  createElement('input', {
                    id: 'kt-r-threshold-input',
                    type: 'number',
                    inputMode: 'numeric',
                    min: 0,
                    max: 99,
                    step: 1,
                    autoComplete: 'off',
                    name: 'kt-compact-threshold',
                    placeholder: '原生…',
                    className: 'kt-r-input kt-r-input-num',
                    'data-kt-rewind-compact-threshold': '',
                    'aria-invalid': thresholdFieldErr ? 'true' : 'false',
                    value: thresholdDraft,
                    onFocus: function () { thresholdInputFocusedRef.current = true },
                    onBlur: function () {
                      thresholdInputFocusedRef.current = false
                      var parsed = parseCompactThreshold(thresholdDraft)
                      if (parsed.ok && parsed.percent !== (compactCfg.thresholdPercent || 0)) void commitThreshold(thresholdDraft)
                      else if (!parsed.ok && thresholdDraft.trim() !== '') { /* 保留输入并提示，不覆盖 */ }
                      else setThresholdDraft(compactCfg.thresholdPercent > 0 ? String(compactCfg.thresholdPercent) : '')
                    },
                    onChange: function (event) { setThresholdDraft(event && event.target ? String(event.target.value) : ''); if (thresholdFieldErr) setThresholdFieldErr(null) },
                    onKeyDown: function (event) {
                      if (event && event.key === 'Enter') { event.preventDefault(); void commitThreshold(thresholdDraft) }
                    },
                  }),
                  createElement('span', { className: 'kt-r-input-suffix' }, '%'),
                  createElement(KtBtn, { size: 'sm', variant: 'outline', minWidth: 56, loading: isPending('threshold'), onClick: function () { void commitThreshold(thresholdDraft) } }, isPending('threshold') ? '…' : '应用')),
                createElement('span', { style: { fontSize: '11px', color: 'var(--kt-r-text-dim)' } }, '0 或留空 = 原生（1–99 整数）')),
              thresholdFieldErr ? createElement('div', { className: 'kt-r-field-err', role: 'alert', style: { marginTop: '-4px' } }, thresholdFieldErr) : null,
              createElement('div', { style: { fontSize: '11px', lineHeight: '16px', color: 'var(--kt-r-text-dim)' } }, '提示：自定义触发占比独立生效（即使选「原生摘要」也会调整自动压缩时机）；手动 /compact 立即执行，不受占比限制。')),

            // 卡片 3：保留要求文档
            createElement(KtCard, {
              title: '必须保留的内容',
              icon: 'lock',
              iconTone: preserveActive ? 'good' : 'neutral',
              subtitle: '可选补充；对话里用户强调要保留的内容会自动保留',
              right: createElement(KtBadge, { tone: preserveActive ? 'good' : (hasPreserveFile ? 'warn' : 'neutral') },
                preserveActive ? '已启用' : (hasPreserveFile ? '空文件（未生效）' : '未设置')),
            },
              !preserveEditing
                ? createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
                    preserveActive
                      ? (preserveText.trim() !== ''
                          ? createElement('div', { className: 'kt-r-preview-box' }, preserveText, preserveText.length > 120 ? createElement('div', { className: 'kt-r-preview-fade' }) : null)
                          : createElement('div', { style: { fontSize: '12px', color: 'var(--kt-r-text-muted)' } }, '保留要求文件已存在；重启 DSH 后可直接在页面内预览与编辑全文。'))
                      : createElement('div', { style: { fontSize: '12px', color: 'var(--kt-r-text-muted)', lineHeight: '18px' } }, '把长期有效的规则写在这里；对话里临时强调的内容压缩时会自动保留。点下面模板一键起步，或自己写。'),
                    createElement('div', { className: 'kt-r-chip-row' },
                      PRESERVE_TEMPLATES.map(function (tpl) {
                        return createElement('button', {
                          key: tpl.id, type: 'button', className: 'kt-r-chip', style: { fontSize: '11.5px', height: '26px' },
                          onClick: function () { openPreserveEditor(tpl.content) },
                        }, ktIcon('plus', 11), tpl.label)
                      })),
                    createElement('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' } },
                      createElement('div', { style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '6px' } },
                        createElement(KtBtn, { variant: 'primary', size: 'sm', icon: preserveActive ? 'edit' : 'plus', onClick: function () { openPreserveEditor() } }, preserveActive ? '编辑保留要求' : '添加保留要求'),
                        createElement(KtBtn, { variant: 'outline', size: 'sm', icon: 'handoff', onClick: startPreserveAgent }, '让 Agent 帮我写')),
                      createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '4px' } },
                        preserveActive ? createElement(KtBtn, { variant: 'ghost', size: 'sm', onClick: function () { setConfirmErr(null); setConfirm({ kind: 'clearPreserve' }) } }, '清空停用') : null,
                        createElement('button', { type: 'button', className: 'kt-r-icon-btn', 'aria-label': '复制保留文档路径', title: '复制文件路径，用外部编辑器修改', onClick: copyPreservePath }, ktIcon(copied ? 'check' : 'copy', 14)))))
                : createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
                    createElement('label', { htmlFor: 'kt-r-preserve-textarea', style: { fontSize: '12px', color: 'var(--kt-r-text-muted)' } }, '每行一条规则，保存后立即写入保留要求文档'),
                    createElement('textarea', {
                      id: 'kt-r-preserve-textarea',
                      ref: preserveTextareaRef,
                      className: 'kt-r-textarea',
                      value: preserveDraft,
                      placeholder: '- 必须逐字保留…',
                      'data-kt-rewind-preserve-input': '',
                      onChange: function (event) { setPreserveDraft(event && event.target ? event.target.value : ''); if (preserveErr) setPreserveErr(null) },
                    }),
                    createElement('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '11px', color: 'var(--kt-r-text-dim)' } },
                      createElement('span', null, preserveDraft.length + ' 字（上限 128 KB）'),
                      preserveDraft.trim() === '' ? createElement('span', null, '清空保存即停用') : null),
                    preserveErr ? createElement('div', { className: 'kt-r-field-err', role: 'alert' }, preserveErr) : null,
                    createElement('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: '8px' } },
                      createElement(KtBtn, { size: 'sm', variant: 'ghost', disabled: isPending('preserve-doc'), onClick: function () { setPreserveEditing(false); setPreserveErr(null) } }, '取消'),
                      createElement(KtBtn, { size: 'sm', variant: 'primary', minWidth: 96, loading: isPending('preserve-doc'), onClick: function () { savePreserveDoc(preserveDraft) } }, isPending('preserve-doc') ? '保存中…' : '保存保留要求'))),
              createElement('div', { className: 'kt-r-path-bar' },
                createElement('span', { className: 'kt-r-path-text', title: compactCfg.preservePath }, compactCfg.preservePath),
                copied ? createElement('span', { style: { fontSize: '11px', color: 'var(--kt-r-success)', flex: 'none' } }, '已复制') : null)),

            // 卡片 4：交接偏好（原来只能改 JSON 的配置）
            createElement(KtCard, {
              title: '对话交接偏好',
              icon: 'undo',
              iconTone: 'info',
              subtitle: '对应 /kt-handoff、kt_handoff 工具与侧栏右键「交接…」',
            },
              createElement('div', { className: 'kt-r-switch-list' },
                createElement(KtSwitchRow, {
                  fieldKey: 'handoffEnabled',
                  label: '启用对话交接',
                  description: '允许把当前对话整理成新会话的第一条消息（需要宿主支持）',
                  checked: compactCfg.handoffEnabled !== false,
                  disabled: isPending('handoffEnabled'),
                  onChange: function (next) { toggleCompactFlag('handoffEnabled', next) },
                }),
                createElement(KtSwitchRow, {
                  fieldKey: 'handoffAutoOpen',
                  label: '交接后自动跳转到新会话',
                  description: '开启时创建交接会话后自动切换界面；关闭则留在原会话',
                  checked: compactCfg.handoffAutoOpen !== false,
                  disabled: isPending('handoffAutoOpen'),
                  onChange: function (next) { toggleCompactFlag('handoffAutoOpen', next) },
                }),
                createElement(KtSwitchRow, {
                  fieldKey: 'handoffDialogPrebuild',
                  label: '打开交接弹窗时预写摘要',
                  description: '开启后一打开弹窗就在后台算摘要，取消交接也会花掉这次预写的 token；关闭则只在点「生成并打开」时写一次',
                  checked: compactCfg.handoffDialogPrebuild === true,
                  disabled: isPending('handoffDialogPrebuild'),
                  onChange: function (next) { toggleCompactFlag('handoffDialogPrebuild', next) },
                })))
          )
        }

        // ---------------- Tab 2：会话整理 ----------------
        function renderTidyTab() {
          if (!data || !data.state || !policyRaw) {
            return createElement('div', { className: 'kt-r-card' }, createElement('div', { className: 'kt-r-loading' }, loadError ? '加载失败' : ktSpin(), loadError ? '点击下方重试' : '正在扫描对话…'))
          }
          var globalPolicy = data.state.global || {}
          var validation = validateTidyPolicyDraft(policyRaw)
          var effectivePreview = Object.assign({}, globalPolicy, validation.policy)
          var dirty = !validation.ok || !isSamePolicy(validation.policy, globalPolicy)
          var presetId = matchTidyPreset(globalPolicy)
          var archivePlan = data.plan && Array.isArray(data.plan.archive) ? data.plan.archive : []
          var deletePlan = data.plan && Array.isArray(data.plan.delete) ? data.plan.delete : []
          var trashItems = Array.isArray(data.trash) ? data.trash : []
          var stats = data.stats || {}
          var skipped = data.plan && data.plan.skipped ? data.plan.skipped : {}
          var skippedSummary = []
          if (skipped.live > 0) skippedSummary.push(skipped.live + ' 个使用中')
          if (skipped.pinned > 0) skippedSummary.push(skipped.pinned + ' 个置顶')
          if (skipped.protected > 0) skippedSummary.push(skipped.protected + ' 个受保护')

          // 生命周期流水线节点
          function pipeNode(name, icon, countText, modeTag, modeTone) {
            return createElement('div', { className: 'kt-r-pipe-node' },
              createElement('span', { style: { color: 'var(--kt-r-text-muted)', display: 'inline-flex' }, 'aria-hidden': 'true' }, ktIcon(icon, 14)),
              createElement('span', { className: 'kt-r-pipe-node-name' }, name),
              createElement('span', { className: 'kt-r-pipe-node-count' }, countText),
              modeTag ? createElement('span', { className: 'kt-r-pipe-mode kt-r-pipe-mode-' + modeTone }, modeTag) : null)
          }
          function pipeLink(valText, label) {
            return createElement('div', { className: 'kt-r-pipe-link', title: label },
              createElement(KtPipePill, null, valText),
              createElement('div', { className: 'kt-r-pipe-line', 'aria-hidden': 'true' }))
          }

          var effectTone = effectivePreview.autoDelete ? 'warn' : (effectivePreview.autoArchive ? 'info' : 'neutral')

          return createElement('div', { className: 'kt-r-panel', role: 'tabpanel', id: 'kt-r-panel-tidy', 'aria-labelledby': 'kt-r-tab-tidy', 'data-kt-r-tabpanel': 'tidy' },
            // 一键整理 Hero
            createElement(KtCard, {
              hero: true,
              heroPending: archivePlan.length + deletePlan.length > 0,
              title: archivePlan.length + deletePlan.length > 0 ? '有对话等待整理' : '会话库很干净',
              icon: archivePlan.length + deletePlan.length > 0 ? 'sparkle' : 'checkCircle',
              iconTone: archivePlan.length + deletePlan.length > 0 ? 'accent' : 'good',
              subtitle: archivePlan.length + deletePlan.length > 0
                ? '按当前策略测算的候选（已排除使用中、置顶与受保护对话）'
                : '当前没有达到整理条件的候选对话',
              right: createElement('button', {
                type: 'button', className: 'kt-r-icon-btn', 'aria-label': '刷新整理状态', title: '重新扫描对话与回收站',
                disabled: isPending('refresh'), 'data-kt-rewind-tidy-refresh': '',
                onClick: function () { void runWithPending('refresh', function () { return refresh().then(function () { void refreshCompact() }) }) },
              }, isPending('refresh') ? ktSpin() : ktIcon('refresh', 15)),
            },
              createElement('div', { className: 'kt-r-hero-stats' },
                createElement('div', { className: 'kt-r-stat-tile' },
                  createElement('div', { className: 'kt-r-stat-label' }, '待归档'),
                  createElement('div', { className: 'kt-r-stat-value' }, archivePlan.length + ' 个'),
                  createElement('div', { className: 'kt-r-stat-sub' }, archivePlan.length ? formatBytesText(data.plan.archiveBytes) : '无候选')),
                createElement('div', { className: 'kt-r-stat-tile' },
                  createElement('div', { className: 'kt-r-stat-label' }, '待移入回收站'),
                  createElement('div', { className: 'kt-r-stat-value' }, deletePlan.length + ' 个'),
                  createElement('div', { className: 'kt-r-stat-sub' }, deletePlan.length ? formatBytesText(data.plan.deleteBytes) : '无候选')),
                createElement('div', { className: 'kt-r-stat-tile' },
                  createElement('div', { className: 'kt-r-stat-label' }, '回收站现存'),
                  createElement('div', { className: 'kt-r-stat-value' }, trashItems.length + ' 个'),
                  createElement('div', { className: 'kt-r-stat-sub' }, trashItems.length ? formatBytesText(trashItems.reduce(function (s, t) { return s + (isFiniteNumber(t.bytes) ? t.bytes : 0) }, 0)) : '空的'))),
              (archivePlan.length > 0 || deletePlan.length > 0)
                ? createElement('div', { className: 'kt-r-hero-actions' },
                    archivePlan.length > 0 ? createElement(KtBtn, {
                      variant: 'primary', icon: 'archive', minWidth: 104,
                      'data-kt-rewind-tidy-archive': '',
                      onClick: function () {
                        setConfirmErr(null)
                        setConfirm({ kind: 'archive', ids: archivePlan.map(function (i) { return i.sessionId }), count: archivePlan.length, bytes: data.plan.archiveBytes || 0 })
                      },
                    }, '归档 ' + archivePlan.length + ' 个…') : null,
                    deletePlan.length > 0 ? createElement(KtBtn, {
                      variant: archivePlan.length > 0 ? 'outline' : 'warnOutline', icon: 'trash', minWidth: 120,
                      'data-kt-rewind-tidy-trash': '',
                      onClick: function () {
                        setConfirmErr(null)
                        setConfirm({ kind: 'trash', ids: deletePlan.map(function (i) { return i.sessionId }), count: deletePlan.length, bytes: data.plan.deleteBytes || 0 })
                      },
                    }, '移入回收站 ' + deletePlan.length + ' 个…') : null,
                    skippedSummary.length ? createElement('span', { style: { fontSize: '11px', color: 'var(--kt-r-text-muted)' }, title: '这些对话已被安全护栏排除，不会被自动处理' }, '已安全跳过：' + skippedSummary.join(' · ')) : null)
                : createElement('div', { className: 'kt-r-fact-row', style: { borderTop: 0, paddingTop: '2px' } },
                    createElement('span', { className: 'kt-r-fact' }, ktIcon('shield', 12), '护栏生效：使用中、置顶、受保护的对话不会被自动处理'),
                    skippedSummary.length ? createElement('span', { style: { fontSize: '11px', color: 'var(--kt-r-text-dim)' } }, '本次已跳过 ' + skippedSummary.join('、')) : null,
                    createElement('span', { style: { fontSize: '11px', color: 'var(--kt-r-text-dim)' } }, '单条对话可在左侧列表右键操作'))),

            // 策略卡：预设 + 生命周期流水线 + 开关 + 精细参数
            createElement(KtCard, {
              title: '自动整理策略',
              icon: 'sliders',
              iconTone: 'accent',
              right: presetId === 'custom' ? createElement(KtBadge, { tone: 'info' }, '自定义参数') : null,
            },
              createElement('div', { className: 'kt-r-preset-grid', role: 'group', 'aria-label': '智能策略预设' },
                TIDY_PRESETS.map(function (preset) {
                  var active = presetId === preset.id
                  var busyThis = isPending('preset-' + preset.id)
                  return createElement('button', {
                    key: preset.id,
                    type: 'button',
                    className: 'kt-r-preset-card',
                    'data-active': active ? 'true' : 'false',
                    'aria-pressed': active ? 'true' : 'false',
                    disabled: isPending('global-save') || busyThis,
                    'data-kt-r-preset': preset.id,
                    onClick: function () { applyPreset(preset) },
                  },
                    busyThis ? createElement('span', { className: 'kt-r-preset-check' }, ktSpin()) : (active ? createElement('span', { className: 'kt-r-preset-check' }, ktIcon('checkCircle', 13)) : (preset.badge ? createElement('span', { className: 'kt-r-preset-tag' }, preset.badge) : null)),
                    createElement('span', { className: 'kt-r-preset-name', style: { paddingRight: active || preset.badge ? '20px' : 0 } }, preset.label),
                    createElement('span', { className: 'kt-r-preset-tagline' }, preset.tagline))
                })),
              createElement('div', { className: 'kt-r-effect-bar', 'data-tone': effectTone },
                createElement('span', { className: 'kt-r-effect-icon', 'aria-hidden': 'true' }, ktIcon(effectTone === 'warn' ? 'alert' : 'info', 14)),
                createElement(KtFadeText, null, describeTidyEffect(validation.ok ? validation.policy : effectivePreview))),

              // 生命周期流水线（随输入实时联动）
              createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
                createElement('div', { style: { display: 'flex', justifyContent: 'space-between', fontSize: '11px', color: 'var(--kt-r-text-muted)' } },
                  createElement('span', null, '对话生命周期流向'),
                  isFiniteNumber(stats.total) ? createElement('span', { style: { fontVariantNumeric: 'tabular-nums' } }, '共管理 ' + stats.total + ' 个会话') : null),
                createElement('div', { className: 'kt-r-pipe', 'data-kt-r-pipeline': '' },
                  pipeNode('活跃', 'folder', isFiniteNumber(stats.active) ? stats.active + ' 个' : '—', null, ''),
                  pipeLink((validation.errors.archiveAfterDays ? globalPolicy.archiveAfterDays : (validation.policy.archiveAfterDays || '?')) + '天', '未归档且闲置满该天数后归档'),
                  pipeNode('已归档', 'archive', isFiniteNumber(stats.archived) ? stats.archived + ' 个' : '—', effectivePreview.autoArchive ? '自动' : '手动', effectivePreview.autoArchive ? 'auto' : 'manual'),
                  pipeLink((validation.errors.deleteAfterDays ? globalPolicy.deleteAfterDays : (validation.policy.deleteAfterDays || '?')) + '天', '已归档且闲置满该天数后移入回收站'),
                  pipeNode('回收站', 'trash', trashItems.length + ' 个', effectivePreview.autoDelete ? '自动' : '手动', effectivePreview.autoDelete ? 'warn' : 'manual'),
                  pipeLink((validation.errors.trashRetentionDays ? globalPolicy.trashRetentionDays : (validation.policy.trashRetentionDays || '?')) + '天', '回收站保留满该天数后物理删除'),
                  pipeNode('已清理', 'eraser', '释放磁盘', '不可恢复', 'warn'))),

              // 两个核心开关
              createElement('div', { className: 'kt-r-switch-list' },
                createElement(KtSwitchRow, {
                  fieldKey: 'autoArchive',
                  label: '自动归档闲置对话',
                  description: '未归档且闲置满 ' + (policyRaw.archiveAfterDays || '?') + ' 天自动收起（不删数据，可随时找回）',
                  checked: policyRaw.autoArchive === true,
                  onChange: function (next) { updatePolicyRaw('autoArchive', next) },
                }),
                createElement(KtSwitchRow, {
                  fieldKey: 'autoDelete',
                  label: '自动移入回收站并清理到期项',
                  description: policyRaw.autoDelete
                    ? '注意：已归档满 ' + (policyRaw.deleteAfterDays || '?') + ' 天自动入站，且回收站满 ' + (policyRaw.trashRetentionDays || '?') + ' 天的条目会自动物理删除，不可恢复！'
                    : '关闭后，移入回收站与清空回收站都必须由你手动确认',
                  tone: policyRaw.autoDelete ? 'warn' : undefined,
                  checked: policyRaw.autoDelete === true,
                  onChange: function (next) { updatePolicyRaw('autoDelete', next) },
                })),

              // 精细参数折叠区
              createElement('div', { style: { borderTop: '0.5px solid var(--kt-r-border)', paddingTop: '4px' } },
                createElement('button', {
                  type: 'button', className: 'kt-r-disclosure', 'aria-expanded': advancedOpen ? 'true' : 'false', onClick: function () { setAdvancedOpen(!advancedOpen) },
                },
                  createElement('span', { className: 'kt-r-disclosure-left' },
                    createElement('span', { className: 'kt-r-chev', 'data-open': advancedOpen ? 'true' : 'false' }, ktIcon('chevronRight', 14)),
                    createElement('span', null, '自定义天数与检查间隔')),
                  Object.keys(policyErrors).length > 0 ? createElement(KtBadge, { tone: 'danger' }, '有参数待修正') : (isSamePolicy(validation.policy, globalPolicy) ? createElement('span', { style: { fontSize: '11.5px', color: 'var(--kt-r-text-muted)' } }, '跟随当前策略') : createElement(KtBadge, { tone: 'accent' }, '已修改'))),
                createElement(KtCollapse, { open: advancedOpen },
                  createElement('div', { className: 'kt-r-collapse-body' },
                    createElement(KtPolicyGrid, {
                      values: policyRaw, errors: policyErrors, namePrefix: 'kt-global',
                      disabled: isPending('global-save'), onChange: updatePolicyRaw,
                    })))),

              // 固定高度保存栏（Clean / Dirty 同构不跳动）
              createElement('div', { className: 'kt-r-savebar', 'data-dirty': dirty ? 'true' : 'false' },
                createElement('div', { className: 'kt-r-savebar-status' },
                  createElement('span', { className: 'kt-r-dot ' + (dirty ? 'kt-r-dot-accent' : 'kt-r-dot-good'), 'aria-hidden': 'true' }),
                  createElement('span', null, dirty ? (validation.ok ? '有未保存的修改' : '参数有误（未改动已保存策略）') : '策略已生效')),
                createElement('div', { className: 'kt-r-savebar-actions' },
                  dirty
                    ? createElement(KtBtn, {
                        size: 'sm', variant: 'ghost', disabled: isPending('global-save'),
                        onClick: function () { setPolicyRaw(policyToRaw(globalPolicy)); setPolicyErrors({}); setError(null) },
                      }, '放弃')
                    : createElement(KtBtn, {
                        size: 'sm', variant: 'ghost', disabled: isPending('global-save') || presetId === 'balanced',
                        onClick: function () { void saveGlobalPolicy(Object.assign({}, TIDY_PRESETS[0].policy), { toastText: '已恢复默认策略' }) },
                      }, '恢复默认'),
                  createElement(KtBtn, {
                    variant: 'primary', size: 'sm', minWidth: 88, loading: isPending('global-save'), dataSave: true,
                    onClick: function () { void saveGlobalPolicy() },
                  }, isPending('global-save') ? '保存中…' : '保存策略')))),

            // 工作区覆盖
            (function () {
              var workspaces = Array.isArray(data.workspaces) ? data.workspaces : []
              var overrides = data.state.workspaces || {}
              var overrideCount = Object.keys(overrides).length
              var shownWs = wsExpand ? workspaces : workspaces.slice(0, 5)
              return createElement(KtCard, {
                title: '工作区独立规则',
                icon: 'folder',
                iconTone: 'cyan',
                subtitle: overrideCount > 0 ? overrideCount + ' 个工作区正在使用独立规则，其余跟随全局' : '所有工作区当前跟随全局策略',
              },
                workspaces.length === 0
                  ? createElement('div', { className: 'kt-r-empty' },
                      createElement('div', { className: 'kt-r-empty-title' }, '暂未读取到工作区'),
                      createElement('div', { className: 'kt-r-empty-desc' }, '在 DSH 中添加工作区并产生对话后，可为单个项目设置不同的整理周期。'))
                  : createElement('div', { className: 'kt-r-row-list' },
                      shownWs.map(function (workspace) {
                        var patch = overrides[workspace.id]
                        var overridden = !!patch
                        var diffs = overridden ? diffPolicyFields(patch, globalPolicy) : []
                        var effective = effectivePolicyFor(data.state, workspace.id)
                        return createElement('div', { key: workspace.id, className: 'kt-r-item-row' },
                          createElement('div', { className: 'kt-r-item-main' },
                            createElement('span', { className: 'kt-r-icon-tile kt-r-icon-tile-neutral', style: { width: '26px', height: '26px' } }, ktIcon('folder', 13)),
                            createElement('div', { className: 'kt-r-item-text' },
                              createElement('div', { className: 'kt-r-item-title', title: workspace.path || workspace.title || workspace.id }, workspace.title || workspace.path || shortIdText(workspace.id)),
                              createElement('div', { className: 'kt-r-item-meta' },
                                overridden
                                  ? (diffs.length ? diffs.slice(0, 2).map(function (d) { return d.text }).join(' · ') + (diffs.length > 2 ? ' 等' : '') : '已覆盖')
                                  : '跟随全局 · 闲置 ' + effective.archiveAfterDays + ' 天归档'))),
                          createElement('div', { className: 'kt-r-item-actions' },
                            overridden ? createElement(KtBadge, { tone: 'accent' }, '独立') : null,
                            createElement(KtBtn, {
                              size: 'sm', variant: 'outline', disabled: isPending('ws-save'),
                              'data-kt-rewind-tidy-ws-edit': workspace.id,
                              onClick: function () { openWorkspaceEditor(workspace) },
                            }, overridden ? '调整' : '覆盖')))
                      }),
                workspaces.length > 5
                  ? createElement(KtBtn, { variant: 'ghost', size: 'sm', className: 'kt-r-more-btn', onClick: function () { setWsExpand(!wsExpand) } }, wsExpand ? '收起列表' : '展开其余 ' + (workspaces.length - 5) + ' 个工作区')
                  : null))
          })())
        }

        // ---------------- Tab 3：回收站、保护与审计 ----------------
        function renderTrashTab() {
          if (!data || !data.state) {
            return createElement('div', { className: 'kt-r-card' }, createElement('div', { className: 'kt-r-loading' }, ktSpin(), '正在加载回收站…'))
          }
          var trashItems = Array.isArray(data.trash) ? data.trash : []
          var now = isFiniteNumber(data.now) ? data.now : Date.now()
          var expiredItems = trashItems.filter(function (item) { return trashDaysLeft(item, data.state, now).expired })
          var trashBytes = trashItems.reduce(function (sum, item) { return sum + (isFiniteNumber(item.bytes) ? item.bytes : 0) }, 0)
          var protectedIds = Array.isArray(data.state.protectedSessionIds) ? data.state.protectedSessionIds : []
          var titles = data.titles || {}
          var shownTrash = trashExpand ? trashItems : trashItems.slice(0, 20)
          var shownProtected = protectedExpand ? protectedIds : protectedIds.slice(0, 10)
          var audit = Array.isArray(data.audit) ? data.audit : []
          var shownAudit = auditExpand ? audit : audit.slice(0, 6)

          var trashHeaderRight = createElement('div', { className: 'kt-r-card-right' },
            expiredItems.length ? createElement(KtBtn, {
              size: 'sm', variant: 'warnOutline', disabled: isPending('op-purgeExpired'),
              'data-kt-rewind-tidy-purge-expired': '',
              onClick: function () {
                setConfirmErr(null)
                setConfirm({ kind: 'purgeExpired', ids: expiredItems.map(function (i) { return i.id }), count: expiredItems.length, bytes: expiredItems.reduce(function (s, i) { return s + (i.bytes || 0) }, 0) })
              },
            }, '清理已到期') : null,
            trashItems.length ? createElement(KtBtn, {
              size: 'sm', variant: 'dangerGhost', disabled: isPending('confirm'),
              'data-kt-rewind-tidy-purge-all': '',
              onClick: function () {
                setConfirmErr(null)
                setConfirm({ kind: 'purgeAll', ids: trashItems.map(function (i) { return i.id }), count: trashItems.length, bytes: trashBytes })
              },
            }, '清空…') : null)

          var trashBody = trashItems.length === 0
            ? createElement('div', { className: 'kt-r-empty' },
                createElement('span', { className: 'kt-r-icon-tile kt-r-icon-tile-good' }, ktIcon('checkCircle', 15)),
                createElement('div', { className: 'kt-r-empty-title' }, '回收站是空的'),
                createElement('div', { className: 'kt-r-empty-desc' }, '移入回收站只是软删除，默认保留 ' + data.state.global.trashRetentionDays + ' 天，期间随时可以一键恢复原路径。'))
            : [
                createElement('div', { key: 'rows', className: 'kt-r-row-list' }, shownTrash.map(function (item) {
                  var left = trashDaysLeft(item, data.state, now)
                  var remainingText = left.expired ? '已到清理期' : ('约剩 ' + left.daysLeft + ' 天可恢复')
                  var opPending = isPending('restore-' + item.id)
                  return createElement('div', { key: item.id, className: 'kt-r-item-row' },
                    createElement('div', { className: 'kt-r-item-main' },
                      createElement('div', { className: 'kt-r-item-text' },
                        createElement('div', { className: 'kt-r-item-title', title: sessionDisplayTitle(item, titles) }, sessionDisplayTitle(item, titles)),
                        createElement('div', { className: 'kt-r-item-meta' }, formatBytesText(item.bytes) + ' · ' + formatRelativeTimeText(item.trashedAt, now) + '移入 · ' + remainingText))),
                    createElement('div', { className: 'kt-r-item-actions' },
                      left.expired ? createElement(KtBadge, { tone: 'danger' }, '已到期') : null,
                      createElement(KtBtn, {
                        size: 'sm', variant: 'outline', icon: 'undo', disabled: opPending,
                        'data-kt-rewind-tidy-restore': item.id,
                        onClick: function () {
                          setError(null)
                          void runWithPending('restore-' + item.id, function () {
                            return callTidy('tidyCall', [JSON.stringify({ op: 'restore', trashId: item.id })]).then(function (raw) {
                              var out = parseTidyInner(raw)
                              if (!out.ok) { notify(out.error, { kind: 'error' }); return }
                              return refresh().then(function () { notify('已恢复对话「' + truncateMiddleText(sessionDisplayTitle(item, titles), 38) + '」', { kind: 'ok' }) })
                            }, function (caught) { notify(formatRemoteError(caught), { kind: 'error' }) })
                          })
                        },
                      }, '恢复'),
                      createElement('button', {
                        type: 'button', className: 'kt-r-icon-btn', 'aria-label': '永久删除此对话', title: '永久删除（不可恢复）', disabled: isPending('confirm'),
                        'data-kt-rewind-tidy-purge-one': item.id, style: { color: 'var(--kt-r-danger)' },
                        onClick: function () { setConfirmErr(null); setConfirm({ kind: 'purgeOne', trashId: item.id, bytes: item.bytes || 0, title: sessionDisplayTitle(item, titles) }) },
                      }, ktIcon('trash', 14))))
                })),
                trashItems.length > 20
                  ? createElement(KtBtn, { key: 'more', variant: 'ghost', size: 'sm', className: 'kt-r-more-btn', onClick: function () { setTrashExpand(!trashExpand) } }, trashExpand ? '收起' : '展开其余 ' + (trashItems.length - 20) + ' 个条目')
                  : null,
              ]

          var protectedBody = protectedIds.length === 0
            ? createElement('div', { style: { fontSize: '12px', color: 'var(--kt-r-text-muted)', lineHeight: '18px' } }, '还没有受保护的对话。在左侧会话上右键选「保护对话」，它就会进入这份白名单。')
            : [
                createElement('div', { key: 'rows', className: 'kt-r-row-list' }, shownProtected.map(function (sessionId) {
                  return createElement('div', { key: sessionId, className: 'kt-r-item-row' },
                    createElement('div', { className: 'kt-r-item-main' },
                      createElement('span', { className: 'kt-r-icon-tile kt-r-icon-tile-good', style: { width: '26px', height: '26px' } }, ktIcon('shield', 13)),
                      createElement('div', { className: 'kt-r-item-text' },
                        createElement('div', { className: 'kt-r-item-title', title: titles[sessionId] || sessionId }, titles[sessionId] || '受保护对话 · ' + shortIdText(sessionId)),
                        createElement('div', { className: 'kt-r-item-meta' }, sessionId))),
                    createElement('div', { className: 'kt-r-item-actions' },
                      createElement(KtBtn, {
                        size: 'sm', variant: 'ghost', disabled: isPending('unprotect-' + sessionId),
                        onClick: function () {
                          void runWithPending('unprotect-' + sessionId, function () {
                            return callTidy('tidyCall', [JSON.stringify({ op: 'unprotect', sessionId: sessionId })]).then(function (raw) {
                              var out = parseTidyInner(raw)
                              if (!out.ok) { notify(out.error, { kind: 'error' }); return }
                              return refresh().then(function () { notify('已取消保护（此后将按普通对话参与整理策略）', { kind: 'ok' }) })
                            }, function (caught) { notify(formatRemoteError(caught), { kind: 'error' }) })
                          })
                        },
                      }, '取消保护')))
                })),
                protectedIds.length > 10
                  ? createElement(KtBtn, { key: 'more', variant: 'ghost', size: 'sm', className: 'kt-r-more-btn', onClick: function () { setProtectedExpand(!protectedExpand) } }, protectedExpand ? '收起' : '展开其余 ' + (protectedIds.length - 10) + ' 个')
                  : null,
              ]

          var auditBody = audit.length === 0
            ? createElement('div', { style: { fontSize: '12px', color: 'var(--kt-r-text-muted)' } }, '暂无整理操作记录')
            : [
                createElement('div', { key: 'rows', className: 'kt-r-row-list' }, shownAudit.map(function (entry, index) {
                  var info = describeAuditEntry(entry, titles, Date.now())
                  var toneKey = info.tone === 'good' ? 'good' : info.tone === 'warn' ? 'warn' : info.tone === 'danger' ? 'danger' : info.tone === 'info' ? 'info' : info.tone === 'accent' ? 'accent' : 'neutral'
                  return createElement('div', { key: String(entry.at) + ':' + index, className: 'kt-r-item-row' },
                    createElement('div', { className: 'kt-r-item-main' },
                      createElement('span', { className: 'kt-r-audit-ico ' + tileToneClass(toneKey) }, ktIcon(info.icon, 14)),
                      createElement('div', { className: 'kt-r-item-text' },
                        createElement('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
                          createElement('span', { className: 'kt-r-item-title' }, info.title),
                          info.actorLabel ? createElement(KtBadge, { tone: entry.actor === 'auto' ? 'cyan' : 'neutral' }, info.actorLabel) : null),
                        info.preview ? createElement('div', { className: 'kt-r-item-meta', title: info.preview }, info.preview) : null)),
                    createElement('span', { className: 'kt-r-item-meta', style: { flex: 'none' }, title: info.fullTime }, info.timeText))
                })),
                audit.length > 6
                  ? createElement(KtBtn, { key: 'more', variant: 'ghost', size: 'sm', className: 'kt-r-more-btn', onClick: function () { setAuditExpand(!auditExpand) } }, auditExpand ? '收起记录' : '查看最近 ' + Math.min(audit.length, 30) + ' 条记录')
                  : null,
              ]

          return createElement('div', { className: 'kt-r-panel', role: 'tabpanel', id: 'kt-r-panel-trash', 'aria-labelledby': 'kt-r-tab-trash', 'data-kt-r-tabpanel': 'trash' },
            createElement(KtCard, {
              title: '回收站', icon: 'trash', iconTone: expiredItems.length > 0 ? 'warn' : 'neutral',
              subtitle: trashItems.length ? trashItems.length + ' 个对话 · 共 ' + formatBytesText(trashBytes) + (expiredItems.length ? ' · ' + expiredItems.length + ' 个已到期' : '') : '被移入回收站的对话会先在这里保留',
              right: trashHeaderRight,
            }, trashBody),
            createElement(KtCard, {
              title: '受保护的对话', icon: 'shield', iconTone: 'good', subtitle: '受保护的对话永不自动归档或移入回收站',
              right: createElement(KtBadge, { tone: protectedIds.length ? 'good' : 'neutral' }, protectedIds.length + ' 个'),
            }, protectedBody),
            createElement(KtCard, {
              title: '最近操作', icon: 'clock', iconTone: 'neutral',
              right: createElement('button', {
                type: 'button', className: 'kt-r-icon-btn', 'aria-label': '刷新记录', title: '刷新记录', disabled: isPending('refresh'),
                onClick: function () { void runWithPending('refresh', function () { return refresh() }) },
              }, ktIcon('refresh', 14)),
            }, auditBody))
        }

        // ---------------- 弹窗渲染 ----------------
        function renderConfirmModal() {
          if (confirmState !== null) lastConfirmRef.current = confirmState
          var c = confirmState || lastConfirmRef.current
          if (!c) return null
          var modalOpen = confirmState !== null
          var confirmBusy = isPending('confirm') || isPending('preserve-doc')
          if (c.kind === 'archive') {
            return createElement(KtModal, {
              open: modalOpen, kind: 'archive', title: '归档这 ' + c.count + ' 个对话？', subtitle: '共 ' + formatBytesText(c.bytes) + ' · 调用 DSH 官方归档',
              icon: 'archive', tone: 'accent', busy: confirmBusy, onClose: function () { setConfirm(null) },
              footer: createElement('div', { style: { display: 'contents' } },
                createElement(KtBtn, { variant: 'outline', modalAutofocus: true, disabled: confirmBusy, onClick: function () { setConfirm(null) } }, '取消'),
                createElement(KtBtn, { variant: 'primary', minWidth: 96, loading: confirmBusy, 'data-kt-rewind-tidy-confirm-yes': 'archive', onClick: executeConfirmedAction }, confirmBusy ? '归档中…' : '确认归档')),
            },
              createElement('ul', { className: 'kt-r-bullet-list' },
                ['归档后侧栏默认隐藏，日志与文件原样保留，不删除任何数据。', '执行后底部会弹出「撤销」按钮；平时也可随时取消归档找回。'].map(function (t, i) {
                  return createElement('li', { key: i, className: 'kt-r-bullet' }, createElement('span', { className: 'kt-r-bullet-ico' }, ktIcon('checkCircle', 14)), createElement('span', null, t))
                })),
              candidateListView(data && data.plan ? data.plan.archive : []),
              confirmErr ? createElement(KtNotice, { kind: 'error', text: confirmErr }) : null)
          }
          if (c.kind === 'trash') {
            var retention = data && data.state && data.state.global ? data.state.global.trashRetentionDays : 7
            return createElement(KtModal, {
              open: modalOpen, kind: 'trash', title: '移入回收站这 ' + c.count + ' 个对话？', subtitle: '已归档且超过删除阈值的对话 · 共 ' + formatBytesText(c.bytes),
              icon: 'trash', tone: 'warn', busy: confirmBusy, onClose: function () { setConfirm(null) },
              footer: createElement('div', { style: { display: 'contents' } },
                createElement(KtBtn, { variant: 'outline', modalAutofocus: true, disabled: confirmBusy, onClick: function () { setConfirm(null) } }, '取消'),
                createElement(KtBtn, { variant: 'primary', minWidth: 110, loading: confirmBusy, 'data-kt-rewind-tidy-confirm-yes': 'trash', onClick: executeConfirmedAction }, confirmBusy ? '处理中…' : '移入回收站')),
            },
              createElement('ul', { className: 'kt-r-bullet-list' },
                ['会话文件从会话列表移出，转入插件回收站目录，不占侧栏视线。', '默认保留 ' + retention + ' 天，期间可一键恢复原路径；若开启「自动移入回收站并清理到期项」，到期会被物理删除。', '确认后底部会出现「撤销」按钮，可立即整批恢复。'].map(function (t, i) {
                  return createElement('li', { key: i, className: 'kt-r-bullet' }, createElement('span', { className: 'kt-r-bullet-ico', style: { color: 'var(--kt-r-warn)' } }, ktIcon('info', 14)), createElement('span', null, t))
                })),
              candidateListView(data && data.plan ? data.plan.delete : []),
              confirmErr ? createElement(KtNotice, { kind: 'error', text: confirmErr }) : null)
          }
          if (c.kind === 'clearPreserve') {
            return createElement(KtModal, {
              open: modalOpen, kind: 'clearPreserve', title: '清空并停用自定义保留要求？', subtitle: '只移除你自己的附加规则，不影响内置交接指南',
              icon: 'trash', tone: 'warn', busy: confirmBusy, onClose: function () { setConfirm(null) },
              footer: createElement('div', { style: { display: 'contents' } },
                createElement(KtBtn, { variant: 'outline', modalAutofocus: true, disabled: confirmBusy, onClick: function () { setConfirm(null) } }, '取消'),
                createElement(KtBtn, { variant: 'primary', minWidth: 96, loading: isPending('preserve-doc'), onClick: function () { void savePreserveDoc('') } }, '清空停用')),
            },
              createElement('p', { style: { margin: 0, fontSize: '12.5px', lineHeight: '20px', color: 'var(--kt-r-text)' } }, '将删除 ' + (compactCfg ? compactCfg.preservePath : '保留要求文档') + '，之后压缩只使用内置交接指南。此操作不可撤销（可先复制内容备份）。'))
          }
          // purgeExpired / purgeAll / purgeOne：不可恢复的物理删除
          var purgeTitle = c.kind === 'purgeOne' ? '永久删除这个对话？' : (c.kind === 'purgeExpired' ? '永久清理 ' + c.count + ' 个已到期条目？' : '清空回收站全部 ' + c.count + ' 个条目？')
          return createElement(KtModal, {
            open: modalOpen, kind: c.kind, title: purgeTitle, subtitle: c.title ? c.title : undefined,
            icon: 'alert', tone: 'danger', busy: confirmBusy, onClose: function () { setConfirm(null) },
            footer: createElement('div', { style: { display: 'contents' } },
              createElement(KtBtn, { variant: 'outline', modalAutofocus: true, disabled: confirmBusy, onClick: function () { setConfirm(null) } }, '取消'),
              createElement(KtBtn, { variant: 'dangerSolid', minWidth: 100, loading: confirmBusy, 'data-kt-rewind-tidy-confirm-yes': c.kind, onClick: executeConfirmedAction }, confirmBusy ? '删除中…' : '永久删除')),
          },
            createElement('div', { className: 'kt-r-effect-bar', 'data-tone': 'warn', style: { background: 'var(--kt-r-danger-bg)', borderColor: 'var(--kt-r-danger-border)' } },
              createElement('span', { className: 'kt-r-effect-icon', style: { color: 'var(--kt-r-danger)' } }, ktIcon('alert', 15)),
              createElement('span', { style: { color: 'var(--kt-r-danger)' } }, '将物理删除会话文件与日志（共 ' + formatBytesText(c.bytes || 0) + '），不经过系统废纸篓，删除后无法恢复。')),
            confirmErr ? createElement(KtNotice, { kind: 'error', text: confirmErr }) : null)
        }

        function renderWsModal() {
          if (wsEdit !== null) lastWsRef.current = wsEdit
          var shownWs = wsEdit || lastWsRef.current
          if (!shownWs || !data || !data.state) return null
          var modalOpen = wsEdit !== null
          var globalPolicy = data.state.global || {}
          var validation = validateTidyPolicyDraft(shownWs.raw)
          var diffs = validation.ok ? diffPolicyFields(validation.policy, globalPolicy) : []
          var busySave = isPending('ws-save')
          function updateWsRaw(key, value) {
            setWsEdit(function (cur) {
              if (!cur) return cur
              var raw = Object.assign({}, cur.raw)
              raw[key] = value
              return { workspaceId: cur.workspaceId, title: cur.title, raw: raw, wasOverridden: cur.wasOverridden }
            })
            setWsErrors(function (cur) { var next = Object.assign({}, cur || {}); delete next[key]; return next })
          }
          var wsPresetId = matchTidyPreset(validation.ok ? validation.policy : {})
          return createElement(KtModal, {
            open: modalOpen, kind: 'wsEdit', title: '「' + shownWs.title + '」的整理规则',
            subtitle: '只保存与全局不同的项；与全局一致的项会继续自动跟随全局',
            icon: 'folder', tone: 'cyan', busy: busySave, onClose: function () { setWsEdit(null) },
            footer: createElement('div', { style: { display: 'contents' } },
              shownWs.wasOverridden
                ? createElement('div', { className: 'kt-r-modal-foot-left' },
                    createElement(KtBtn, { variant: 'ghost', disabled: busySave, onClick: function () { void saveWorkspacePolicy(shownWs.workspaceId, null) } }, '移除独立规则'))
                : null,
              createElement(KtBtn, { variant: 'outline', modalAutofocus: true, disabled: busySave, onClick: function () { setWsEdit(null) } }, '取消'),
              createElement(KtBtn, {
                variant: 'primary', minWidth: 92, loading: busySave,
                onClick: function () {
                  if (!wsEdit) return
                  var res = validateTidyPolicyDraft(shownWs.raw)
                  if (!res.ok) { setWsErrors(res.errors); return }
                  setWsErrors({})
                  void saveWorkspacePolicy(shownWs.workspaceId, res.policy)
                },
              }, busySave ? '保存中…' : '保存规则')),
          },
            createElement('div', { className: 'kt-r-chip-row', role: 'group', 'aria-label': '套用预设到此工作区' },
              TIDY_PRESETS.map(function (preset) {
                return createElement('button', {
                  key: preset.id, type: 'button', className: 'kt-r-chip', 'aria-pressed': wsPresetId === preset.id ? 'true' : 'false',
                  onClick: function () { setWsEdit(function (cur) { return cur ? Object.assign({}, cur, { raw: policyToRaw(preset.policy) }) : cur }); setWsErrors({}) },
                }, preset.label)
              })),
            createElement('div', { className: 'kt-r-switch-list' },
              createElement(KtSwitchRow, {
                label: '自动归档（当前工作区）', description: '闲置满 ' + (shownWs.raw.archiveAfterDays || '?') + ' 天的未归档对话自动归档',
                checked: shownWs.raw.autoArchive === true, onChange: function (next) { updateWsRaw('autoArchive', next) },
              }),
              createElement(KtSwitchRow, {
                label: '自动移入回收站与清理', description: shownWs.raw.autoDelete ? '开启后到期回收站条目也会自动物理删除！' : '移入回收站与清空保持手动',
                tone: shownWs.raw.autoDelete ? 'warn' : undefined,
                checked: shownWs.raw.autoDelete === true, onChange: function (next) { updateWsRaw('autoDelete', next) },
              })),
            createElement(KtPolicyGrid, { values: shownWs.raw, errors: wsErrors, namePrefix: 'kt-ws', disabled: busySave, onChange: updateWsRaw }),
            createElement('div', { style: { fontSize: '12px', color: 'var(--kt-r-text-muted)' } },
              diffs.length === 0 ? '当前设置与全局策略完全一致，保存后不产生独立覆盖。' : '将覆盖全局的 ' + diffs.length + ' 项：' + diffs.map(function (d) { return d.text }).join(' · ')),
            wsSaveErr ? createElement(KtNotice, { kind: 'error', text: wsSaveErr, onDismiss: function () { setWsSaveErr(null) } }) : null)
        }

        var trashCount = data && Array.isArray(data.trash) ? data.trash.length : 0
        var tidyPendingCount = data && data.plan ? ((Array.isArray(data.plan.archive) ? data.plan.archive.length : 0) + (Array.isArray(data.plan.delete) ? data.plan.delete.length : 0)) : 0
        var contextPendingCount = contextGuardPendingCount(contextGuardData)

        function renderContextTab() {
          return createElement(ContextGuardSettingsPanel, {
            data: contextGuardData,
            onData: setContextGuardData,
            notify: notify,
          })
        }

        function onTabsKeyDown(event) {
          if (!event) return
          var next = null
          if (event.key === 'ArrowRight') next = (selectedIndex + 1) % tabs.length
          else if (event.key === 'ArrowLeft') next = (selectedIndex - 1 + tabs.length) % tabs.length
          else if (event.key === 'Home') next = 0
          else if (event.key === 'End') next = tabs.length - 1
          if (next !== null) {
            event.preventDefault()
            event.stopPropagation()
            var nextId = tabs[next].id
            viaKeyboardRef.current = true
            setTab(nextId)
            if (rootRef.current) {
              var btn = rootRef.current.querySelector('#kt-r-tab-' + nextId)
              if (btn && typeof btn.focus === 'function') btn.focus()
            }
          }
        }

        var autoStatus = (function () {
          if (!data || !data.state || !data.state.global) return { text: '加载中…', dot: 'kt-r-dot-accent' }
          var g = data.state.global
          if (g.autoDelete) return { text: '全自动托管中', dot: 'kt-r-dot-warn' }
          if (g.autoArchive) return { text: '自动归档已开启', dot: 'kt-r-dot-good' }
          return { text: '纯手动模式', dot: 'kt-r-dot-accent' }
        })()

        var rootChildren = [
          createElement('div', { key: 'topbar', className: 'kt-r-topbar' },
            createElement('div', { className: 'kt-r-brand' },
              createElement('span', { className: 'kt-r-brand-mark', 'aria-hidden': 'true' }, ktIcon('compress', 16)),
              createElement('h2', { className: 'kt-r-title' }, '对话整理')),
            createElement('span', { className: 'kt-r-status-pill', title: '当前自动整理状态' },
              createElement('span', { className: 'kt-r-dot ' + autoStatus.dot, 'aria-hidden': 'true' }), autoStatus.text)),
          createElement('div', {
            key: 'tabs', ref: tabsBarRef, className: 'kt-r-tabs', role: 'tablist', 'aria-label': '对话整理分区', onKeyDown: onTabsKeyDown,
          },
            createElement('span', { ref: tabsIndRef, className: 'kt-r-tabs-ind', 'aria-hidden': 'true' }),
            tabs.map(function (t) {
              var selected = tab === t.id
              var badgeNode = null
              if (t.id === 'tidy' && tidyPendingCount > 0) badgeNode = createElement(KtCountPop, { value: tidyPendingCount, className: 'kt-r-tab-count', title: tidyPendingCount + ' 个候选待整理' }, tidyPendingCount > 999 ? '999+' : tidyPendingCount)
              if (t.id === 'trash' && trashCount > 0) badgeNode = createElement(KtCountPop, { value: trashCount, className: 'kt-r-tab-count kt-r-tab-count-neutral', title: '回收站有 ' + trashCount + ' 个条目' }, trashCount > 999 ? '999+' : trashCount)
              if (t.id === 'context' && contextPendingCount > 0) badgeNode = createElement(KtCountPop, { value: contextPendingCount, className: 'kt-r-tab-count', title: contextPendingCount + ' 项上下文守护配置待确认' }, contextPendingCount > 999 ? '999+' : contextPendingCount)
              return createElement('button', {
                key: t.id,
                id: 'kt-r-tab-' + t.id,
                type: 'button',
                role: 'tab',
                className: 'kt-r-tab',
                'aria-selected': selected ? 'true' : 'false',
                'aria-controls': 'kt-r-panel-' + t.id,
                tabIndex: selected ? 0 : -1,
                'data-kt-r-tab': t.id,
                onClick: function () { setTab(t.id) },
              }, ktIcon(t.icon, 14), createElement('span', null, t.label), badgeNode)
            })),
          loadError && !data ? createElement('div', { key: 'load-err', style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
            createElement(KtNotice, { kind: 'error', text: '读取整理数据失败：' + loadError }),
            createElement('div', null, createElement(KtBtn, { size: 'sm', variant: 'outline', onClick: function () { void refresh(); void refreshCompact() } }, '重试'))) : null,
          error ? createElement(KtNotice, { key: 'err', kind: 'error', text: error, onDismiss: function () { setError(null) } }) : null,
          message ? createElement(KtNotice, { key: 'msg', kind: 'info', text: message.text, onDismiss: function () { setMessage(null) } }) : null,
          createElement(KtTabStage, {
            key: 'tab-stage',
            activeKey: tab,
            order: tabs.map(function (t) { return t.id }),
            viaKeyboardRef: viaKeyboardRef,
            renderPanel: function (keyName) {
              if (keyName === 'tidy') return renderTidyTab()
              if (keyName === 'trash') return renderTrashTab()
              if (keyName === 'context') return renderContextTab()
              return renderCompactTab()
            },
          }),
          createElement('div', { key: 'modals', style: { display: 'contents' } }, renderConfirmModal(), renderWsModal()),
          toast && uiPrimitives && typeof uiPrimitives.Toast === 'function'
            ? createElement(uiPrimitives.Toast, {
                key: 'toast-' + toast.id,
                text: toast.text,
                tone: toast.kind === 'ok' ? 'success' : undefined,
                icon: toast.kind === 'error' || toast.kind === 'warn' ? ktIcon('alert', 15) : undefined,
                holdMs: toast.holdMs,
                actions: toast.actionLabel ? [{
                  label: toast.actionLabel,
                  onClick: function () {
                    var fn = toast.onAction
                    setToast(null)
                    if (typeof fn === 'function') void fn()
                  },
                }] : undefined,
                onDone: function () {
                  var id = toast.id
                  setToast(function (cur) { return cur && cur.id === id ? null : cur })
                },
              })
            : null,
        ]

        return createElement(react.Fragment, null,
          createElement('div', { ref: rootRef, className: 'kt-rewind-tidy', 'data-kt-rewind-tidy': '' }, rootChildren),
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

        runtime._startSessionWithDraft = function (prompt) {
          try {
            if (ctx.uiWorkspace && typeof ctx.uiWorkspace.startSession === 'function') {
              ctx.uiWorkspace.startSession(undefined, { prompt: prompt, whenDraftExists: 'replace' })
              return true
            }
          } catch (error) {
            showToast('error', '新建对话失败：' + formatRemoteError(error))
            return false
          }
          showToast('warn', '当前宿主不支持直接新建对话，请手动新建对话后粘贴规则说明')
          return false
        }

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
        ctx.slots.inject('conversation.composer.dock', function () {
          return ctx.slots.register({
            name: 'conversation.composer.dock',
            id: 'kt-tool-status',
            order: 5,
            inject: function (sessionId) { return { sessionId: sessionId ? String(sessionId) : '' } },
          }, ToolStatusPill)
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
          try {
            if (scope && typeof scope.effect === 'function') {
              scope.effect(function () {
                return function () { if (runtime.call === call) runtime.call = null }
              }, 'kt-rewind.remote-call-cleanup')
            }
          } catch { /* noop */ }
          function makeInject(sessionId, variant) {
            return {
              variant: variant,
              rewindTo: function (seq) { return call('rewindTo', [sessionId, seq]) },
              retryTurn: function (seq) { return call('retryTurn', [sessionId, seq]) },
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
