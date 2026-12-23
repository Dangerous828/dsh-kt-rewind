// lib/gate.mjs — 会话空闲检查 + 回退确认门（零依赖）。

import { CONFIRM_APPROVE_LABEL, CONFIRM_CANCEL_LABEL, CONFIRM_CHANNELS, CONFIRM_QUESTION_ID, LIMITS } from './constants.mjs'

/**
 * 回退确认结果。
 * @typedef {object} ConfirmVerdict
 * @property {boolean} allowed - 是否放行（false 一律失败关闭）。
 * @property {string} channel - 'userQuestions'|'approval'|'none'。
 * @property {string} [reason] - 拒绝/不可用原因。
 */

/** 回退确认的默认文案（回退语义）。 */
export const DEFAULT_CONFIRM_TEXT = Object.freeze({
  question: '回退会话到这条消息之前？',
  approveLabel: CONFIRM_APPROVE_LABEL,
  approveDescription: '用官方 surface replace 把该消息到末尾从模型上下文移除；被遮蔽内容会先归档，可用 /kt-rewind undo 撤销。',
  cancelLabel: CONFIRM_CANCEL_LABEL,
})

/**
 * 给 promise 加超时 race，超时后 reject 并清理定时器。
 * @template T
 * @param {Promise<T>} promise - 待等待的调用。
 * @param {number} timeoutMs - 超时毫秒。
 * @param {string} label - 超时文案前缀。
 * @returns {Promise<T>} 原结果或超时错误。
 */
async function raceWithTimeout(promise, timeoutMs, label) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * 会话当前是否有开放轮次（最后一个 turn/start 未被 turn/end 闭合）。
 * @param {Array<{type: string, data?: object}>} [events] - 会话事件。
 * @returns {boolean} 有开放轮次。
 */
export function hasOpenTurn(events) {
  let open = false
  for (const event of events ?? []) {
    if (event.type === 'turn/start') open = true
    else if (event.type === 'turn/end') open = false
  }
  return open
}

/**
 * 会话是否忙（存在未闭合的 turn 或 step）。空闲返回 null。
 * @param {Array<{type: string, data?: {turn?: number, step?: number}}>} [events] - 会话事件。
 * @returns {string | null} 忙的原因；空闲返回 null。
 */
export function busyReason(events) {
  let openTurn
  let openStep
  for (const event of events ?? []) {
    const data = event.data ?? {}
    if (event.type === 'turn/start') {
      openTurn = data.turn
      openStep = undefined
    } else if (event.type === 'step/start') {
      if (openTurn === undefined) openTurn = data.turn
      openStep = { turn: data.turn, step: data.step }
    } else if (event.type === 'step/end') {
      openStep = undefined
    } else if (event.type === 'turn/end') {
      openTurn = undefined
      openStep = undefined
    }
  }
  if (openTurn !== undefined && openStep !== undefined) {
    return `存在未结束的轮次/步骤（turn ${openStep.turn ?? openTurn}, step ${openStep.step ?? '?'}）`
  }
  if (openTurn !== undefined) return `存在未结束的轮次（turn ${openTurn}）`
  if (openStep !== undefined) return `存在未结束的步骤（turn ${openStep.turn ?? '?'}, step ${openStep.step ?? '?'}）`
  return null
}

/**
 * 选择确认通道：Config.confirmVia 显式指定，'auto' 优先 userQuestions、
 * 其次 approval；两者皆无 → 'none'（失败关闭）。
 * @param {string} confirmVia - CONFIRM_CHANNELS 之一。
 * @param {{get: (name: string) => unknown}} ctx - Cordis ctx。
 * @returns {string} 通道名。
 */
export function pickChannel(confirmVia, ctx) {
  if (confirmVia === CONFIRM_CHANNELS.USER_QUESTIONS) return CONFIRM_CHANNELS.USER_QUESTIONS
  if (confirmVia === CONFIRM_CHANNELS.APPROVAL) return CONFIRM_CHANNELS.APPROVAL
  if (ctx.get('userQuestions') !== undefined) return CONFIRM_CHANNELS.USER_QUESTIONS
  if (ctx.get('approval') !== undefined) return CONFIRM_CHANNELS.APPROVAL
  return 'none'
}

/**
 * 向用户确认一次对话回退。任何回答者缺失/抛错/取消 → allowed=false（失败关闭）。
 * approval 通道要求会话有开放轮次：命令运行于轮次之间，无开放轮次时直接失败关闭。
 * @param {{ctx: {get: (name: string) => unknown}, confirmVia: string, summary: string, question?: string, approveLabel?: string, approveDescription?: string, cancelLabel?: string, confirmTimeoutMs?: number}} deps - 依赖与文案。
 * @param {unknown} agent - 命令所属 agent。
 * @param {AbortSignal} signal - 取消信号。
 * @returns {Promise<ConfirmVerdict>} 裁决。
 */
export async function confirmRewind(deps, agent, signal) {
  const channel = pickChannel(deps.confirmVia, deps.ctx)
  const agentRef = /** @type {{session?: {snapshotEvents?: () => Array<{type: string, data?: object}>, events?: Array<{type: string, data?: object}>}} | null | undefined} */ (agent)
  const text = {
    question: deps.question ?? DEFAULT_CONFIRM_TEXT.question,
    approveLabel: deps.approveLabel ?? DEFAULT_CONFIRM_TEXT.approveLabel,
    approveDescription: deps.approveDescription ?? DEFAULT_CONFIRM_TEXT.approveDescription,
    cancelLabel: deps.cancelLabel ?? DEFAULT_CONFIRM_TEXT.cancelLabel,
  }
  if (channel === CONFIRM_CHANNELS.USER_QUESTIONS) {
    const service = /** @type {{ask?: (input: object) => Promise<{answers?: Array<{id: string, selected?: unknown, custom?: unknown}>}>}} */ (deps.ctx.get('userQuestions'))
    if (service === undefined || typeof service.ask !== 'function') {
      return { allowed: false, channel, reason: 'no userQuestions answerer (fail closed)' }
    }
    const timeoutMs = deps.confirmTimeoutMs ?? LIMITS.DEFAULT_CONFIRM_TIMEOUT_MS
    try {
      const answer = /** @type {{answers?: Array<{id: string, selected?: unknown, custom?: unknown}>} | undefined} */ (await raceWithTimeout(
        service.ask({
          questions: [{
            id: CONFIRM_QUESTION_ID,
            question: text.question,
            detail: deps.summary,
            options: [
              { label: text.approveLabel, description: text.approveDescription },
              { label: text.cancelLabel, description: '不做任何操作。' },
            ],
          }],
          agent,
          signal,
        }),
        timeoutMs,
        'userQuestions ask',
      ))
      const item = answer?.answers?.find(entry => entry.id === CONFIRM_QUESTION_ID)
      const selected = Array.isArray(item?.selected) ? item.selected : []
      const custom = typeof item?.custom === 'string' && item.custom.length > 0 ? item.custom : undefined
      if (custom !== undefined) {
        return { allowed: false, channel, reason: 'free-text answer is not an approval' }
      }
      if (selected.includes(text.approveLabel)) return { allowed: true, channel }
      return { allowed: false, channel, reason: 'user chose not to rewind' }
    } catch (error) {
      return { allowed: false, channel, reason: `userQuestions ask failed: ${error instanceof Error ? error.message : String(error)}` }
    }
  }
  if (channel === CONFIRM_CHANNELS.APPROVAL) {
    if (!hasOpenTurn(typeof agentRef?.session?.snapshotEvents === 'function' ? agentRef.session.snapshotEvents() : agentRef?.session?.events)) {
      return {
        allowed: false,
        channel,
        reason: 'approval requires an open turn; /kt-rewind commands run between turns — mount userQuestions or set confirmVia: userQuestions',
      }
    }
    const service = /** @type {{request?: (input: object) => Promise<string>}} */ (deps.ctx.get('approval'))
    if (service === undefined || typeof service.request !== 'function') {
      return { allowed: false, channel, reason: 'no approval answerer (fail closed)' }
    }
    const timeoutMs = deps.confirmTimeoutMs ?? LIMITS.DEFAULT_CONFIRM_TIMEOUT_MS
    try {
      const outcome = await raceWithTimeout(
        service.request({ agent, toolName: 'kt-rewind', reason: deps.summary, signal }),
        timeoutMs,
        'approval request',
      )
      if (outcome === 'allowed-once') return { allowed: true, channel }
      return { allowed: false, channel, reason: `approval outcome ${JSON.stringify(outcome)}` }
    } catch (error) {
      return { allowed: false, channel, reason: `approval ask failed: ${error instanceof Error ? error.message : String(error)}` }
    }
  }
  return { allowed: false, channel: 'none', reason: 'no confirmation answerer available (fail closed)' }
}
