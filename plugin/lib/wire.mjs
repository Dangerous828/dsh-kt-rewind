// lib/wire.mjs — ktRewind Typert Remote wire 契约（与 client/index.js 的
// REWIND_INVOCATIONS 描述符同形；host ./typert 清单与 client Remote 共用）。
//
// service/namespace: 'ktRewind'
// 12 个描述符：
//   listCheckpoints(sessionId)、rewindTo(sessionId, seq)、deleteMessage(sessionId, seq)、
//   deleteTurn(sessionId, seq)、withdrawMessage(sessionId, seq)、undo(sessionId)、
//   handoffSession(sessionId, focus)、handoffOptions(sessionId)、
//   handoffSessionWithOptions(sessionId, focus, optionsJson)、
//   tidyGet()、tidySavePolicy(policyJson)、tidyCall(opJson)
// strict codec（mode:'strict' + create() 工厂）；方法按位置参数调用。
// 内层返回 {ok:true, affected, text?} 或 {ok:false, error:string}；withdrawMessage
// 成功必带 text（原文）。交接/整理方法见 docs/CONTRACT-host-client.md。

import { z } from 'zod'

export const WIRE_PACKAGE = 'dsh-kt-rewind'
export const REWIND_SERVICE = 'ktRewind'

/** 参数：sessionId（非空字符串）。 */
export const sessionIdSchema = z.string().min(1)

/** 参数：seq（非负安全整数）。 */
export const seqSchema = z.number().int().nonnegative()

/** 参数：普通字符串（focus / JSON 文本）。 */
export const stringSchema = z.string()

/** 检查点列表行（客户端 listCheckpoints 只要求 rows 数组）。 */
export const checkpointRowSchema = z.object({
  short: z.number().int().positive().optional(),
  seq: z.number().int().nonnegative(),
  time: z.number().int().nonnegative(),
  preview: z.string(),
})

/** listCheckpoints 返回：{rows}（失败时附带 error，rows 为空数组）。 */
export const checkpointListSchema = z.object({
  ok: z.boolean().optional(),
  rows: z.array(checkpointRowSchema),
  error: z.string().optional(),
})

/** 变更类方法返回：{ok:true, affected, text?} | {ok:false, error}。 */
export const rewindResultSchema = z.object({
  ok: z.boolean(),
  affected: z.number().int().nonnegative().optional(),
  text: z.string().optional(),
  error: z.string().optional(),
})

/** 交接结果：{ok, sessionId?, title?, deferredPrompt?, draftText?, warning?, error?}。 */
export const handoffResultSchema = z.object({
  ok: z.boolean(),
  sessionId: z.string().optional(),
  title: z.string().optional(),
  // 交接「不自动发送」分支：宿主返回这两字段，客户端据此回填输入框并保留首条消息草稿。
  deferredPrompt: z.boolean().optional(),
  draftText: z.string().optional(),
  warning: z.string().optional(),
  error: z.string().optional(),
})

/** 整理类结果：{ok, json?: string, error?: string}（json 为 JSON 文本载荷）。 */
export const jsonResultSchema = z.object({
  ok: z.boolean(),
  json: z.string().optional(),
  error: z.string().optional(),
})

const SOURCE_LOCATION = Object.freeze({ file: 'lib/wire.mjs', line: 1, column: 1 })

/**
 * strict codec：只有 create() 工厂一个面（运行时只认 create().parse）。
 * @param {string} typeSymbol - typert 类型符号。
 * @param {{parse: (value: unknown) => unknown}} schema - 校验器（zod schema 或等价对象）。
 * @returns {{mode: 'strict', typeSymbol: string, create: () => {parse: (value: unknown) => unknown}}} codec。
 */
function strictCodec(typeSymbol, schema) {
  return Object.freeze({
    mode: 'strict',
    typeSymbol,
    create: () => schema,
  })
}

/**
 * 参数描述符。
 * @param {string} name - 参数名 / wire 名。
 * @param {{parse: (value: unknown) => unknown}} parser - 校验器。
 * @returns {object} 参数描述符。
 */
function param(name, parser) {
  return Object.freeze({
    name,
    wire: name,
    source: 'json',
    codec: strictCodec(`${WIRE_PACKAGE}/types#${name}`, parser),
  })
}

/**
 * 方法描述符。
 * @param {string} method - 方法名。
 * @param {object[]} parameters - 参数描述符。
 * @param {string} resultTypeSymbol - 结果类型符号。
 * @param {{parse: (value: unknown) => unknown}} resultParser - 结果校验器。
 * @returns {object} 描述符。
 */
function descriptor(method, parameters, resultTypeSymbol, resultParser) {
  return Object.freeze({
    id: `${WIRE_PACKAGE}#${REWIND_SERVICE}/${method}`,
    service: REWIND_SERVICE,
    namespace: REWIND_SERVICE,
    method,
    invocation: Object.freeze({ kind: 'direct' }),
    parameters: Object.freeze(parameters),
    result: strictCodec(`${WIRE_PACKAGE}/types#${resultTypeSymbol}`, resultParser),
    sourceLocation: SOURCE_LOCATION,
  })
}

const SESSION_ID_PARAM = param('sessionId', sessionIdSchema)
const SEQ_PARAM = param('seq', seqSchema)
const FOCUS_PARAM = param('focus', stringSchema)
const JSON_PARAM = param('policyJson', stringSchema)
const OPTIONS_PARAM = param('optionsJson', stringSchema)
const OP_PARAM = param('opJson', stringSchema)

const LIST_CHECKPOINTS_DESCRIPTOR = descriptor('listCheckpoints', [SESSION_ID_PARAM], 'CheckpointList', checkpointListSchema)
const REWIND_TO_DESCRIPTOR = descriptor('rewindTo', [SESSION_ID_PARAM, SEQ_PARAM], 'RewindResult', rewindResultSchema)
const RETRY_TURN_DESCRIPTOR = descriptor('retryTurn', [SESSION_ID_PARAM, SEQ_PARAM], 'RewindResult', rewindResultSchema)
const DELETE_MESSAGE_DESCRIPTOR = descriptor('deleteMessage', [SESSION_ID_PARAM, SEQ_PARAM], 'RewindResult', rewindResultSchema)
const DELETE_TURN_DESCRIPTOR = descriptor('deleteTurn', [SESSION_ID_PARAM, SEQ_PARAM], 'RewindResult', rewindResultSchema)
const WITHDRAW_MESSAGE_DESCRIPTOR = descriptor('withdrawMessage', [SESSION_ID_PARAM, SEQ_PARAM], 'RewindResult', rewindResultSchema)
const UNDO_DESCRIPTOR = descriptor('undo', [SESSION_ID_PARAM], 'RewindResult', rewindResultSchema)
const HANDOFF_SESSION_DESCRIPTOR = descriptor('handoffSession', [SESSION_ID_PARAM, FOCUS_PARAM], 'HandoffResult', handoffResultSchema)
const HANDOFF_OPTIONS_DESCRIPTOR = descriptor('handoffOptions', [SESSION_ID_PARAM], 'JsonResult', jsonResultSchema)
const HANDOFF_SESSION_WITH_OPTIONS_DESCRIPTOR = descriptor('handoffSessionWithOptions', [SESSION_ID_PARAM, FOCUS_PARAM, OPTIONS_PARAM], 'HandoffResult', handoffResultSchema)
const TIDY_GET_DESCRIPTOR = descriptor('tidyGet', [], 'JsonResult', jsonResultSchema)
const TIDY_SAVE_POLICY_DESCRIPTOR = descriptor('tidySavePolicy', [JSON_PARAM], 'JsonResult', jsonResultSchema)
const TIDY_CALL_DESCRIPTOR = descriptor('tidyCall', [OP_PARAM], 'JsonResult', jsonResultSchema)

/** ktRewind Remote 调用清单（./typert 清单与 client Remote 贡献共用）。 */
export const REWIND_INVOCATIONS = Object.freeze([
  LIST_CHECKPOINTS_DESCRIPTOR,
  REWIND_TO_DESCRIPTOR,
  RETRY_TURN_DESCRIPTOR,
  DELETE_MESSAGE_DESCRIPTOR,
  DELETE_TURN_DESCRIPTOR,
  WITHDRAW_MESSAGE_DESCRIPTOR,
  UNDO_DESCRIPTOR,
  HANDOFF_SESSION_DESCRIPTOR,
  HANDOFF_OPTIONS_DESCRIPTOR,
  HANDOFF_SESSION_WITH_OPTIONS_DESCRIPTOR,
  TIDY_GET_DESCRIPTOR,
  TIDY_SAVE_POLICY_DESCRIPTOR,
  TIDY_CALL_DESCRIPTOR,
])
