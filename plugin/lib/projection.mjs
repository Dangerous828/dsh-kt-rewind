// lib/projection.mjs — session projection 'kt-rewind'：折叠回退标记事件为 hidden 区间。
//
// 契约（docs/CONTRACT-host-client.md）：
// key: 'kt-rewind'
// wire/state: { version: 1, hidden: [{ startSeq, endSeq, markerSeq }] }
// hidden 由日志里带 source.kind 'plugin:kt-rewind'（回退标记）或 'plugin:kt-rewind-compact'（压缩）的 replace 事件折叠得到；
// markerSeq 为标记事件自身 seq。

import { z } from 'zod'
import { HANDOFF_RECORD_TYPE, HIDE_RANGE_RECORD_TYPE, PROJECTION_KEY } from './constants.mjs'
import { isCompactMarkerEvent, isRewindMarkerEvent } from './truncation-plan.mjs'

/** 单条隐藏区间。 */
export const hiddenRangeSchema = z.object({
  startSeq: z.number().int().nonnegative(),
  endSeq: z.number().int().nonnegative(),
  markerSeq: z.number().int().nonnegative(),
  seqs: z.array(z.number().int().nonnegative()).optional(),
})

/** 交接自动打开提示（由 plugin:kt-rewind/handoff 仅日志记录折叠而来）。 */
export const handoffProjectionSchema = z.object({
  to: z.string().min(1),
  title: z.string(),
  seq: z.number().int().nonnegative(),
  time: z.number().int().nonnegative(),
  open: z.boolean(),
})

/** 投影状态 / wire 载荷 schema。 */
export const ktRewindProjectionSchema = z.object({
  version: z.literal(1),
  hidden: z.array(hiddenRangeSchema),
  handoff: handoffProjectionSchema.optional(),
})

/** @typedef {{version: 1, hidden: Array<{startSeq: number, endSeq: number, markerSeq: number}>, handoff?: {to: string, title: string, seq: number, time: number, open: boolean}}} KtRewindProjectionState */

/**
 * 把一条 hidden 区间并入列表：同一 markerSeq 的标记区间与 hide-range 记录合并，
 * 而不是后者顶掉前者（seqs 取并集，区间取并，旧日志里没有 seqs 的一侧不新增该字段）。
 * @param {Array<{startSeq: number, endSeq: number, markerSeq: number, seqs?: number[]}>} ranges - 现有区间。
 * @param {{startSeq: number, endSeq: number, markerSeq: number, seqs?: number[]}} incoming - 新区间。
 * @returns {Array<{startSeq: number, endSeq: number, markerSeq: number, seqs?: number[]}>} 合并后的区间列表。
 */
function mergeHiddenRange(ranges, incoming) {
  const index = ranges.findIndex(range => range.markerSeq === incoming.markerSeq)
  if (index === -1) return [...ranges, incoming]
  const previous = ranges[index]
  /** @type {{startSeq: number, endSeq: number, markerSeq: number, seqs?: number[]}} */
  const merged = {
    startSeq: Math.min(previous.startSeq, incoming.startSeq),
    endSeq: Math.max(previous.endSeq, incoming.endSeq),
    markerSeq: incoming.markerSeq,
  }
  if (Array.isArray(previous.seqs) || Array.isArray(incoming.seqs)) {
    const union = new Set([...(previous.seqs ?? []), ...(incoming.seqs ?? [])])
    merged.seqs = [...union].sort((a, b) => a - b)
  }
  return ranges.map((range, position) => (position === index ? merged : range))
}

/**
 * 初始状态（空日志）。
 * @returns {KtRewindProjectionState} 初始状态。
 */
export function initKtRewindProjection() {
  return { version: 1, hidden: [] }
}

/**
 * 纯转移：遇到本插件的 replace 标记事件追加 hidden 区间；无关事件原引用返回。
 * @param {KtRewindProjectionState} state - 上一状态。
 * @param {{type?: string, seq?: number, surfaceOp?: unknown, data?: unknown}} event - 会话事件。
 * @returns {KtRewindProjectionState} 下一状态（无关事件为同一引用）。
 */
export function applyKtRewindProjection(state, event) {
  if (event?.ignorable === true && event.type === HIDE_RANGE_RECORD_TYPE) {
    const data = event.data
    if (data === null || typeof data !== 'object'
      || !Number.isInteger(data.startSeq) || !Number.isInteger(data.endSeq)
      || !Array.isArray(data.seqs)) return state
    const seqs = [...new Set(data.seqs.filter(s => Number.isInteger(s) && s >= 0))].sort((a, b) => a - b)
    const markerSeq = Number.isInteger(data.markerSeq) ? data.markerSeq : event.seq
    return { ...state, version: 1, hidden: mergeHiddenRange(state.hidden, { startSeq: data.startSeq, endSeq: data.endSeq, markerSeq, seqs }) }
  }
  if (event?.ignorable === true && event.type === HANDOFF_RECORD_TYPE) {
    const data = event.data
    if (data === null || typeof data !== 'object'
      || typeof data.to !== 'string' || data.to === ''
      || !Number.isInteger(event.seq)) return state
    return {
      ...state,
      handoff: {
        to: data.to,
        title: typeof data.title === 'string' ? data.title : '',
        seq: event.seq,
        time: Number.isFinite(event.time) ? Math.trunc(event.time) : 0,
        open: data.open !== false,
      },
    }
  }
  if (!isRewindMarkerEvent(event) && !isCompactMarkerEvent(event)) return state
  const op = /** @type {{op: 'replace', startSeq: number, endSeq: number}} */ (/** @type {unknown} */ (event.surfaceOp))
  if (!Number.isInteger(op.startSeq) || !Number.isInteger(op.endSeq) || !Number.isInteger(event.seq)) return state
  return {
    ...state,
    version: 1,
    hidden: mergeHiddenRange(state.hidden, { startSeq: op.startSeq, endSeq: op.endSeq, markerSeq: event.seq }),
  }
}

/**
 * 状态 → wire 载荷（状态本身即 wire 形状；保持引用稳定）。
 * @param {KtRewindProjectionState} state - 状态。
 * @returns {KtRewindProjectionState} wire 值。
 */
export function viewKtRewindProjection(state) {
  return state
}

/** 'kt-rewind' 投影单元定义（供 ctx.sessionProjections.register）。 */
export const ktRewindProjectionDefinition = {
  key: /** @type {const} */ (PROJECTION_KEY),
  stateSchema: ktRewindProjectionSchema,
  stateVersion: 0,
  init: initKtRewindProjection,
  apply: applyKtRewindProjection,
  wire: {
    viewSchema: ktRewindProjectionSchema,
    view: viewKtRewindProjection,
  },
}
