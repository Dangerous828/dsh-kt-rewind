// lib/projection.mjs — session projection 'kt-rewind'：折叠回退标记事件为 hidden 区间。
//
// 契约（docs/CONTRACT-host-client.md）：
// key: 'kt-rewind'
// wire/state: { version: 1, hidden: [{ startSeq, endSeq, markerSeq }] }
// hidden 由日志里带 source.kind 'plugin:kt-rewind'（回退标记）或 'plugin:kt-rewind-compact'（压缩）的 replace 事件折叠得到；
// markerSeq 为标记事件自身 seq。

import { z } from 'zod'
import { HANDOFF_RECORD_TYPE, PROJECTION_KEY } from './constants.mjs'
import { isCompactMarkerEvent, isRewindMarkerEvent } from './truncation-plan.mjs'

/** 单条隐藏区间。 */
export const hiddenRangeSchema = z.object({
  startSeq: z.number().int().nonnegative(),
  endSeq: z.number().int().nonnegative(),
  markerSeq: z.number().int().nonnegative(),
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
    hidden: [...state.hidden, { startSeq: op.startSeq, endSeq: op.endSeq, markerSeq: event.seq }],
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
