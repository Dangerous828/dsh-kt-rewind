// lib/truncation-plan.mjs — 原地回退/删除的截断规划（纯函数，零依赖）。
//
// 输入：会话事件数组 + 当前 surface 节点 seq 列表 + 目标消息 seq。
// 输出：surface replace 的闭区间 {startSeq, endSeq}（端点为当前 surface 节点），
// 或结构化错误（目标不在 surface / 已被遮蔽 / 受保护节点）。
//
// 规则：
// - 永不覆盖 surface 节点 0（system prompt）：目标位于 index 0 时返回 PROTECTED_NODE。
// - 回退到检查点：从目标 user/message 节点到当前 surface 末尾。
// - 删除单条：user/message 只覆盖自身；assistant/message 连同其后节点
//   （tool/result 节点组）直到下一个 user/assistant 节点之前。
// - 删除整轮：目标 user/message 节点起到下一个真实用户消息（或 surface 末尾）
//   之前的全部节点（用户消息 + 助手回复 + 工具调用/结果等）。

import { COMPACT_SOURCE_KIND, MARKER_SOURCE_KIND } from './constants.mjs'

/**
 * 建立 seq → 事件 的索引（入口一次 O(n)，避免逐节点 find 的 O(n²)）。
 * @param {readonly {type: string, seq: number}[]} events - 事件日志。
 * @returns {Map<number, {type: string, seq: number, data?: any}>} 索引。
 */
export function indexEvents(events) {
  /** @type {Map<number, any>} */
  const map = new Map()
  if (Array.isArray(events)) {
    for (const event of events) {
      if (event !== null && typeof event === 'object' && typeof event.seq === 'number') map.set(event.seq, event)
    }
  }
  return map
}

/**
 * 事件类型查询。
 * @param {Map<number, {type: string}>} bySeq - seq 索引。
 * @param {number} seq - 事件 seq。
 * @returns {string | undefined} 事件类型。
 */
function typeAt(bySeq, seq) {
  return bySeq.get(seq)?.type
}

/**
 * 是否为工具调用内容块（兼容 camelCase 与 snake_case）。
 * @param {unknown} block - 内容块。
 * @returns {boolean} 是工具调用块返回 true。
 */
export function isToolCallBlock(block) {
  if (block === null || typeof block !== 'object') return false
  const type = /** @type {{type?: unknown}} */ (block).type
  return type === 'tool-call' || type === 'tool_call'
}

/**
 * tool/result 事件对应的 callId。
 * @param {any} event - tool/result 事件。
 * @returns {string | undefined} callId。
 */
export function toolResultCallId(event) {
  const id = event?.data?.message?.source?.callId ?? event?.data?.message?.toolCallId ?? event?.data?.callId
  return typeof id === 'string' ? id : undefined
}

/**
 * 真实用户消息守卫：user/message 必须带 source.kind==='user'。
 * @param {{type: string, seq: number, data?: {source?: {kind?: string}}}} event - 已定位的目标事件。
 * @param {number} targetSeq - 目标 seq。
 * @param {string} actionLabel - 操作名称（用于报错）。
 * @returns {{ok: false, error: {code: string, message: string}} | null} 非真实用户消息时返回失败。
 */
function guardRealUserMessage(event, targetSeq, actionLabel) {
  if (event.type !== 'user/message') return null
  if (event.data?.source?.kind === 'user') return null
  return fail('TARGET_NOT_REAL_USER_MESSAGE', `${actionLabel}的目标必须是真实用户消息（seq ${targetSeq} 的 source.kind 是 ${String(event.data?.source?.kind ?? 'undefined')}）`)
}

/**
 * 结构化失败。
 * @param {string} code - 错误码。
 * @param {string} message - 说明。
 * @returns {{ok: false, error: {code: string, message: string}}} 失败结果。
 */
function fail(code, message) {
  return { ok: false, error: { code, message } }
}

/**
 * 目标定位：在 surface 中找 index，并区分"不在日志"与"已被遮蔽"。
 * @param {readonly {type: string, seq: number}[]} events - 事件日志。
 * @param {readonly number[]} surfaceNodes - 当前 surface 节点 seq（有序）。
 * @param {number} targetSeq - 目标 seq。
 * @returns {{ok: true, index: number, event: {type: string, seq: number}} | {ok: false, error: {code: string, message: string}}} 定位结果。
 */
function locate(events, surfaceNodes, targetSeq) {
  if (!Array.isArray(events) || !Array.isArray(surfaceNodes)) {
    return fail('INVALID_INPUT', 'events 与 surfaceNodes 必须是数组')
  }
  if (!Number.isInteger(targetSeq) || targetSeq < 0) {
    return fail('INVALID_TARGET', `目标 seq 必须是非负整数，收到 ${String(targetSeq)}`)
  }
  const index = surfaceNodes.indexOf(targetSeq)
  const bySeq = indexEvents(events)
  if (index !== -1) {
    const event = bySeq.get(targetSeq)
    if (event === undefined) {
      return fail('TARGET_NOT_FOUND', `目标 seq ${targetSeq} 在事件日志中不存在`)
    }
    return { ok: true, index, event }
  }
  const inLog = bySeq.has(targetSeq)
  if (inLog) {
    return fail('TARGET_SHADOWED', `目标消息 seq ${targetSeq} 已被回退或遮蔽，不在当前 surface 中`)
  }
  return fail('TARGET_NOT_FOUND', `目标消息 seq ${targetSeq} 不存在`)
}

/**
 * 校验目标节点不是受保护的 surface 节点 0。
 * @param {number} index - surface index。
 * @returns {{ok: false, error: {code: string, message: string}} | null} 受保护时返回失败。
 */
function guardNodeZero(index) {
  if (index === 0) {
    return fail('PROTECTED_NODE', 'surface 节点 0（system prompt）不可被回退或删除覆盖')
  }
  return null
}

/**
 * 从目标 surface 节点到当前 surface 末尾的 replace 区间。
 * @param {readonly {type: string, seq: number}[]} events - 会话事件日志。
 * @param {readonly number[]} surfaceNodes - 当前 surface 节点 seq 列表。
 * @param {number} targetSeq - 目标 seq。
 * @param {readonly string[]} allowedTypes - 允许的目标事件类型。
 * @param {string} notAllowedCode - 类型不允许时的错误码。
 * @returns {{ok: true, mode: 'rewind', startSeq: number, endSeq: number, startIndex: number, endIndex: number, shadowedSeqs: number[], affected: number} | {ok: false, error: {code: string, message: string}}} 规划结果。
 */
function planRangeToEnd(events, surfaceNodes, targetSeq, allowedTypes, notAllowedCode) {
  const located = locate(events, surfaceNodes, targetSeq)
  if (!located.ok) return located
  const protectedError = guardNodeZero(located.index)
  if (protectedError !== null) return protectedError
  if (!allowedTypes.includes(located.event.type)) {
    return fail(notAllowedCode, `目标 seq ${targetSeq} 的类型是 ${located.event.type}，不支持该操作`)
  }
  const shadowedSeqs = surfaceNodes.slice(located.index)
  if (shadowedSeqs.length === 0) return fail('EMPTY_RANGE', '目标区间为空，没有可回退的 surface 节点')
  return {
    ok: true,
    mode: 'rewind',
    startSeq: shadowedSeqs[0],
    endSeq: shadowedSeqs[shadowedSeqs.length - 1],
    startIndex: located.index,
    endIndex: surfaceNodes.length - 1,
    shadowedSeqs: [...shadowedSeqs],
    affected: shadowedSeqs.length,
  }
}

/**
 * 规划"回退到检查点"：从目标 user/message 节点到当前 surface 末尾。
 * @param {readonly {type: string, seq: number}[]} events - 会话事件日志。
 * @param {readonly number[]} surfaceNodes - 当前 surface 节点 seq 列表。
 * @param {number} targetSeq - 检查点对应的 user/message 事件 seq。
 * @returns {{ok: true, mode: 'rewind', startSeq: number, endSeq: number, startIndex: number, endIndex: number, shadowedSeqs: number[], affected: number} | {ok: false, error: {code: string, message: string}}} 规划结果。
 */
export function planRewind(events, surfaceNodes, targetSeq) {
  const plan = planRangeToEnd(events, surfaceNodes, targetSeq, ['user/message'], 'TARGET_NOT_USER_MESSAGE')
  if (!plan.ok && plan.error.code === 'TARGET_NOT_USER_MESSAGE') {
    return fail('TARGET_NOT_USER_MESSAGE', `只能回退到用户消息检查点（seq ${targetSeq} 不是 user/message）`)
  }
  return plan
}

/**
 * 规划"回退到此消息之前"：允许目标为 user/message 或 assistant/message，
 * 从该节点到当前 surface 末尾（供消息行 remote 入口使用）。
 * @param {readonly {type: string, seq: number}[]} events - 会话事件日志。
 * @param {readonly number[]} surfaceNodes - 当前 surface 节点 seq 列表。
 * @param {number} targetSeq - 目标消息节点 seq。
 * @returns {{ok: true, mode: 'rewind', startSeq: number, endSeq: number, startIndex: number, endIndex: number, shadowedSeqs: number[], affected: number} | {ok: false, error: {code: string, message: string}}} 规划结果。
 */
export function planRewindBeforeMessage(events, surfaceNodes, targetSeq) {
  return planRangeToEnd(events, surfaceNodes, targetSeq, ['user/message', 'assistant/message'], 'UNSUPPORTED_TARGET')
}

/**
 * 规划「重试本轮回答」：移除目标真实用户消息本身及其后全部 surface 节点（供随后原内容重发）。
 * @param {readonly {type: string, seq: number, data?: any}[]} events - 会话事件日志。
 * @param {readonly number[]} surfaceNodes - 当前 surface 节点 seq 列表。
 * @param {number} targetSeq - 目标真实用户消息 seq。
 * @returns {any} 规划结果。
 */
export function planRetryTurn(events, surfaceNodes, targetSeq) {
  const plan = planRewind(events, surfaceNodes, targetSeq)
  if (!plan.ok) return plan
  const target = indexEvents(events).get(targetSeq)
  const notReal = guardRealUserMessage(target, targetSeq, '重试本轮回答')
  if (notReal !== null) return notReal
  return plan
}


/**
 * 规划"回退到此消息"（保留目标消息）：目标 user/assistant 节点保留，
 * 只移除它之后的全部 surface 节点；目标已是最后一条时返回 EMPTY_RANGE。
 * @param {readonly {type: string, seq: number}[]} events - 会话事件日志。
 * @param {readonly number[]} surfaceNodes - 当前 surface 节点 seq 列表。
 * @param {number} targetSeq - 目标消息节点 seq。
 * @returns {{ok: true, mode: 'rewind', startSeq: number, endSeq: number, startIndex: number, endIndex: number, shadowedSeqs: number[], affected: number} | {ok: false, error: {code: string, message: string}}} 规划结果。
 */
export function planRewindAfterMessage(events, surfaceNodes, targetSeq) {
  const located = locate(events, surfaceNodes, targetSeq)
  if (!located.ok) return located
  const protectedError = guardNodeZero(located.index)
  if (protectedError !== null) return protectedError
  const targetType = located.event.type
  if (targetType !== 'user/message' && targetType !== 'assistant/message') {
    return fail('UNSUPPORTED_TARGET', `只能回退到用户或助手消息（seq ${targetSeq} 的类型是 ${targetType}）`)
  }
  const notReal = guardRealUserMessage(located.event, targetSeq, '回退到此消息')
  if (notReal !== null) return notReal
  // 选中的助手消息若带工具调用，其后的 tool/result 组是这条消息的一部分，必须一起保留；
  // 只删到下一个 user/assistant 消息之前的节点。每个 toolCall 都必须有对应 callId 的 tool/result。
  const bySeq = indexEvents(events)
  let keepEndIndex = located.index
  if (targetType === 'assistant/message') {
    for (let index = located.index + 1; index < surfaceNodes.length; index += 1) {
      const nextType = typeAt(bySeq, surfaceNodes[index])
      if (nextType === 'user/message' || nextType === 'assistant/message') break
      keepEndIndex = index
    }
    const content = located.event.data?.message?.content
    const toolCalls = Array.isArray(content) ? content.filter(isToolCallBlock) : []
    if (toolCalls.length > 0) {
      const resultCallIds = new Set()
      for (let index = located.index + 1; index <= keepEndIndex; index += 1) {
        const next = bySeq.get(surfaceNodes[index])
        if (next?.type !== 'tool/result') continue
        const callId = toolResultCallId(next)
        if (callId !== undefined) resultCallIds.add(callId)
      }
      const complete = toolCalls.every(block => typeof block.id === 'string' && resultCallIds.has(block.id))
      if (!complete) {
        return fail('TOOL_RESULT_MISSING', '选中的助手消息带工具调用，但后面找不到对应 callId 的工具结果，无法保留整组；请改用「删除单条」或回退到它之前的消息')
      }
    }
  }
  const shadowedSeqs = surfaceNodes.slice(keepEndIndex + 1)
  if (shadowedSeqs.length === 0) {
    return fail('EMPTY_RANGE', '目标消息之后没有可回退的消息')
  }
  return {
    ok: true,
    mode: 'rewind',
    startSeq: shadowedSeqs[0],
    endSeq: shadowedSeqs[shadowedSeqs.length - 1],
    startIndex: keepEndIndex + 1,
    endIndex: surfaceNodes.length - 1,
    shadowedSeqs: [...shadowedSeqs],
    affected: shadowedSeqs.length,
  }
}

/**
 * 规划"删除单条"：user/message 只覆盖自身；assistant/message 连同其后节点
 * （tool/result 节点组）直到下一个 user/assistant 节点之前。
 * @param {readonly {type: string, seq: number}[]} events - 会话事件日志。
 * @param {readonly number[]} surfaceNodes - 当前 surface 节点 seq 列表。
 * @param {number} targetSeq - 目标消息节点 seq。
 * @returns {{ok: true, mode: 'delete', startSeq: number, endSeq: number, startIndex: number, endIndex: number, shadowedSeqs: number[], affected: number} | {ok: false, error: {code: string, message: string}}} 规划结果。
 */
export function planDelete(events, surfaceNodes, targetSeq) {
  const located = locate(events, surfaceNodes, targetSeq)
  if (!located.ok) return located
  const protectedError = guardNodeZero(located.index)
  if (protectedError !== null) return protectedError
  const targetType = located.event.type
  if (targetType !== 'user/message' && targetType !== 'assistant/message') {
    return fail('UNSUPPORTED_TARGET', `只支持删除用户或助手消息（seq ${targetSeq} 的类型是 ${targetType}）`)
  }
  const notReal = guardRealUserMessage(located.event, targetSeq, '删除单条')
  if (notReal !== null) return notReal
  const bySeq = indexEvents(events)
  let endIndex = located.index
  if (targetType === 'assistant/message') {
    for (let index = located.index + 1; index < surfaceNodes.length; index += 1) {
      const nextType = typeAt(bySeq, surfaceNodes[index])
      if (nextType === 'user/message' || nextType === 'assistant/message') break
      endIndex = index
    }
  }
  const shadowedSeqs = surfaceNodes.slice(located.index, endIndex + 1)
  return {
    ok: true,
    mode: 'delete',
    startSeq: shadowedSeqs[0],
    endSeq: shadowedSeqs[shadowedSeqs.length - 1],
    startIndex: located.index,
    endIndex,
    shadowedSeqs: [...shadowedSeqs],
    affected: shadowedSeqs.length,
  }
}

/** 解析删除整轮应起始的真实用户消息 seq：传用户消息取自身，传助手消息回溯所属轮的真实用户提问。 */
export function resolveTurnUserSeq(events, surfaceNodes, targetSeq) {
  const bySeq = indexEvents(events)
  const index = surfaceNodes.indexOf(targetSeq)
  if (index === -1) return null
  const target = bySeq.get(targetSeq)
  const isRealUser = (e) => e?.type === 'user/message' && e?.data?.source?.kind === 'user'
  if (isRealUser(target)) return targetSeq
  if (target?.type !== 'assistant/message') return null
  for (let i = index - 1; i >= 1; i -= 1) {
    const seq = surfaceNodes[i]
    if (isRealUser(bySeq.get(seq))) return seq
  }
  return null
}

/**
 * 规划「删除整轮」：从目标用户消息（或目标助手消息所属轮的真实用户消息）起，
 * 到下一个真实用户消息之前的全部 surface 节点；没有下一个则到 surface 末尾。
 * 该轮的 AI 回复、工具调用与结果、注入上下文一并移除；后续轮次保留。
 * @param {readonly {type: string, seq: number, data?: {source?: {kind?: string}}}[]} events - 会话事件日志。
 * @param {readonly number[]} surfaceNodes - 当前 surface 节点 seq 列表。
 * @param {number} targetSeq - 目标用户消息或助手消息节点 seq。
 * @returns {{ok: true, mode: 'delete-turn', startSeq: number, endSeq: number, startIndex: number, endIndex: number, shadowedSeqs: number[], affected: number} | {ok: false, error: {code: string, message: string}}} 规划结果。
 */
export function planDeleteTurn(events, surfaceNodes, targetSeq) {
  const rawLocated = locate(events, surfaceNodes, targetSeq)
  if (!rawLocated.ok) return rawLocated
  const nodeZeroError = guardNodeZero(rawLocated.index)
  if (nodeZeroError !== null) return nodeZeroError
  if (rawLocated.event.type === 'user/message') {
    const notReal = guardRealUserMessage(rawLocated.event, targetSeq, '删除整轮')
    if (notReal !== null) return notReal
  }
  const userSeq = resolveTurnUserSeq(events, surfaceNodes, targetSeq)
  const userIndex = userSeq === null ? -1 : surfaceNodes.indexOf(userSeq)
  if (userIndex < 0) {
    return fail('UNSUPPORTED_TARGET', `删除整轮只支持用户消息或本轮助手回复（seq ${targetSeq} 找不到所属的真实用户提问）`)
  }
  const located = locate(events, surfaceNodes, userSeq)
  if (!located.ok) return located
  const bySeq = indexEvents(events)
  let endIndex = surfaceNodes.length - 1
  for (let index = located.index + 1; index < surfaceNodes.length; index += 1) {
    const next = bySeq.get(surfaceNodes[index])
    if (next?.type === 'user/message' && next?.data?.source?.kind === 'user') {
      endIndex = index - 1
      break
    }
  }
  if (endIndex < located.index) return fail('EMPTY_RANGE', '目标区间为空，没有可删除的 surface 节点')
  const shadowedSeqs = surfaceNodes.slice(located.index, endIndex + 1)
  return {
    ok: true,
    mode: 'delete-turn',
    startSeq: shadowedSeqs[0],
    endSeq: shadowedSeqs[shadowedSeqs.length - 1],
    startIndex: located.index,
    endIndex,
    shadowedSeqs: [...shadowedSeqs],
    affected: shadowedSeqs.length,
  }
}

/**
 * 计算删除操作在聊天界面应精确隐藏的日志事件 seq 集合（包含该轮非 surface 生命周期事件如 turn/start、turn/end、assistant/attempt），
 * 保证界面上的过程卡、报错卡与模型上下文同步消失，且不波及相邻轮次。
 * @param {readonly {type: string, seq: number}[]} events - 会话事件日志。
 * @param {{startSeq: number, endSeq: number, shadowedSeqs: number[]}} plan - 删除规划结果。
 * @param {'delete' | 'delete-turn'} kind - 删除类型。
 * @returns {number[]} 应隐藏的 seq 列表（去重升序）。
 */
export function computeUiHiddenSeqsForPlan(events, plan, kind, surfaceNodes = []) {
  const list = Array.isArray(events) ? events.filter(e => e && Number.isInteger(e.seq)) : []
  const surfaceSet = new Set(Array.isArray(surfaceNodes) ? surfaceNodes : [])
  const seqSet = new Set(plan.shadowedSeqs || [])
  if (kind === 'delete-turn') {
    const startSeq = plan.startSeq
    // 找到目标提问所在日志回合的 turn/start；若目标提问前已有前一轮的 turn/start（或注入在同回合里），只从本轮 turn/start 起算
    let turnStartSeq = startSeq
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const e = list[i]
      if (e.seq > startSeq) continue
      if (e.type === 'turn/start') { turnStartSeq = e.seq; break }
      if (e.type === 'turn/end') break
    }
    let nextTurnStartSeq = Infinity
    for (const e of list) {
      if (e.seq > turnStartSeq && e.type === 'turn/start') { nextTurnStartSeq = e.seq; break }
    }
    for (const e of list) {
      if (e.seq < turnStartSeq || e.seq >= nextTurnStartSeq) continue
      if (surfaceSet.has(e.seq) && !seqSet.has(e.seq)) continue
      seqSet.add(e.seq)
    }
  } else {
    // delete 单条：若目标 assistant 带工具调用，把对应非 surface 的 tool/call 事件 seq 也纳入隐藏（让界面工具卡一并消失）
    const shadowedTools = list.filter(e => e.type === 'tool/result' && seqSet.has(e.seq)).map(e => e.data?.callId || e.data?.message?.toolCallId).filter(Boolean)
    const ids = new Set(shadowedTools)
    for (const e of list) {
      if (e.type === 'tool/call' && ids.has(e.data?.callId)) seqSet.add(e.seq)
    }
  }
  return [...seqSet].sort((a, b) => a - b)
}

/**
 * 计算任意 replace 区间（回退 / 回退到此消息 / 重试 / 撤回）在聊天界面应精确隐藏的日志事件 seq 集合。
 *
 * 与 computeUiHiddenSeqsForPlan 的差别：不依赖删除类型，按区间自身定位所属日志回合——
 * 从区间起点向前找最近的一个 turn/start（遇到 turn/end 说明上一轮已收尾，不再往前），
 * 从区间终点向后找本回合的 turn/end（先遇到 turn/start 说明后面已开新回合，不越界），
 * 把这段回合内的非 surface 生命周期事件（turn/start、step/start|end、assistant/attempt、
 * llm/retry、turn/end 等）并入隐藏集合。这样失败轮次的「本轮运行失败」报错卡（锚在 turn/end）
 * 会随回退一起消失，而相邻回合的事件不会被误吞。
 * @param {readonly {type: string, seq: number}[]} events - 会话事件日志。
 * @param {{startSeq: number, endSeq: number, shadowedSeqs?: number[]}} plan - 截断规划结果。
 * @param {readonly number[]} [surfaceNodes] - 当前 surface 节点 seq（仍可见的节点不隐藏）。
 * @returns {number[]} 应隐藏的 seq 列表（去重升序）。
 */
export function computeUiHiddenSeqsForRange(events, plan, surfaceNodes = []) {
  const list = Array.isArray(events) ? events.filter(e => e && Number.isInteger(e.seq)) : []
  const surfaceSet = new Set(Array.isArray(surfaceNodes) ? surfaceNodes : [])
  const seqSet = new Set(Array.isArray(plan?.shadowedSeqs) ? plan.shadowedSeqs : [])
  if (!Number.isInteger(plan?.startSeq) || !Number.isInteger(plan?.endSeq)) {
    return [...seqSet].sort((a, b) => a - b)
  }
  const ordered = [...list].sort((a, b) => a.seq - b.seq)
  // 区间起点所在回合：向前找最近 turn/start，先遇到 turn/end 说明起点之前的一轮已结束。
  let turnStartSeq = plan.startSeq
  for (let i = ordered.length - 1; i >= 0; i -= 1) {
    const e = ordered[i]
    if (e.seq > plan.startSeq) continue
    if (e.type === 'turn/start') { turnStartSeq = e.seq; break }
    if (e.type === 'turn/end') break
  }
  // 区间终点所在回合的收尾：向后找本回合 turn/end；先遇到 turn/start 则不跨进下一轮。
  let turnEndSeq = plan.endSeq
  for (const e of ordered) {
    if (e.seq <= plan.endSeq) continue
    if (e.type === 'turn/start') break
    if (e.type === 'turn/end') { turnEndSeq = e.seq; break }
  }
  for (const e of ordered) {
    if (e.seq < turnStartSeq || e.seq > turnEndSeq) continue
    if (surfaceSet.has(e.seq) && !seqSet.has(e.seq)) continue
    seqSet.add(e.seq)
  }
  return [...seqSet].sort((a, b) => a - b)
}

/**
 * 目标用户消息是否是当前 surface 里最后一条真实用户消息（撤回并重发的前提）。
 * @param {readonly {type: string, seq: number, data?: {source?: {kind?: string}}}[]} events - 会话事件日志。
 * @param {readonly number[]} surfaceNodes - 当前 surface 节点 seq 列表。
 * @param {number} targetSeq - 目标 seq。
 * @returns {boolean} 是最后一条真实用户消息返回 true。
 */
export function isLastRealUserMessage(events, surfaceNodes, targetSeq) {
  if (!Array.isArray(events) || !Array.isArray(surfaceNodes)) return false
  const index = surfaceNodes.indexOf(targetSeq)
  if (index === -1) return false
  const bySeq = indexEvents(events)
  for (let cursor = index + 1; cursor < surfaceNodes.length; cursor += 1) {
    const event = bySeq.get(surfaceNodes[cursor])
    if (event?.type === 'user/message' && event?.data?.source?.kind === 'user') return false
  }
  return true
}

/**
 * 统一入口：mode='rewind' 走 planRewind，mode='delete' 走 planDelete。
 * @param {readonly {type: string, seq: number}[]} events - 会话事件日志。
 * @param {readonly number[]} surfaceNodes - 当前 surface 节点 seq 列表。
 * @param {number} targetSeq - 目标 seq。
 * @param {'rewind' | 'delete'} [mode] - 模式。
 * @returns {ReturnType<typeof planRewind> | ReturnType<typeof planDelete>} 规划结果。
 */
export function planTruncation(events, surfaceNodes, targetSeq, mode = 'rewind') {
  return mode === 'delete'
    ? planDelete(events, surfaceNodes, targetSeq)
    : planRewind(events, surfaceNodes, targetSeq)
}

/**
 * sourceEventSeqs 的存储安全顺序：3 个及以上连续 seq 时把最后一个放最前，
 * 避免 JSONL 持久层的范围压缩把运行时数组写成 pair（见 ref truncation-plan）。
 * @param {readonly number[]} shadowedSeqs - 升序的遮蔽节点 seq。
 * @returns {number[]} 供 surface replace 使用的 sourceEventSeqs。
 */
export function seqsForStorage(shadowedSeqs) {
  if (shadowedSeqs.length < 3) return [...shadowedSeqs]
  return [shadowedSeqs[shadowedSeqs.length - 1], ...shadowedSeqs.slice(0, -1)]
}

/**
 * 是否为 kt-rewind 回退标记事件。
 * @param {unknown} event - 会话事件。
 * @returns {boolean} true 表示本插件的 replace 标记。
 */
export function isRewindMarkerEvent(event) {
  if (event === null || typeof event !== 'object') return false
  const candidate = /** @type {{type?: unknown, surfaceOp?: unknown, data?: {source?: {kind?: unknown}}}} */ (event)
  return candidate.type === 'user/message'
    && candidate.data?.source?.kind === MARKER_SOURCE_KIND
    && candidate.surfaceOp !== null
    && typeof candidate.surfaceOp === 'object'
    && /** @type {{op?: unknown}} */ (candidate.surfaceOp).op === 'replace'
}

/**
 * 是否为 kt-rewind 压缩交接文档的 replace 事件（旧对话被隐藏，但文档本身按普通消息显示）。
 * @param {unknown} event - 会话事件。
 * @returns {boolean} true 表示压缩替换事件。
 */
export function isCompactMarkerEvent(event) {
  if (event === null || typeof event !== 'object') return false
  const candidate = /** @type {{type?: unknown, surfaceOp?: unknown, data?: {source?: {kind?: unknown}}}} */ (event)
  return candidate.type === 'user/message'
    && candidate.data?.source?.kind === COMPACT_SOURCE_KIND
    && candidate.surfaceOp !== null
    && typeof candidate.surfaceOp === 'object'
    && /** @type {{op?: unknown}} */ (candidate.surfaceOp).op === 'replace'
}
