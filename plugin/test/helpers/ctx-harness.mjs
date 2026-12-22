// test/helpers/ctx-harness.mjs — 组装测试用 Cordis 上下文（真 cordis + 真 SessionStore
// + 真 CommandRuntime + 真 SessionProjectionRegistry + mock storageDomain / userQuestions / approval）。

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import { ktRewindDomainSpec } from '../../lib/domain.mjs'

/**
 * 构造 mock 存储领域 facility（'kt-rewind' 单表内存实现）。
 * @param {{mediumVersion?: number, seedGlobal?: {shortCounters?: Record<string, number>}, seedRecords?: Record<string, object>}} [opts]
 * @returns {{facility: {open: (spec: {name: string, version: number}) => Promise<object>}, records: Map<string, object>, opened: object[], specVersions: number[], globalOf: () => {shortCounters?: Record<string, number>} | null}}
 */
export function makeDomainFacility(opts = {}) {
  const { mediumVersion } = opts
  const records = new Map()
  for (const [key, record] of Object.entries(opts.seedRecords ?? {})) records.set(key, record)
  const opened = []
  const specVersions = []
  let sealedVersion = mediumVersion
  let globalValue = opts.seedGlobal ?? null
  /** @param {Map<string, object>} map */
  const makeTable = (map) => ({
    get: (/** @type {string} */ key) => map.get(key),
    put: async (/** @type {string} */ key, /** @type {object} */ value) => { map.set(key, value) },
    delete: async (/** @type {string} */ key) => map.delete(key),
    update: async (/** @type {string} */ key, /** @type {(current: object) => object} */ fn) => {
      const current = map.get(key)
      if (current === undefined) throw new Error('missing-key')
      map.set(key, fn(current))
    },
    entries: () => [...map.entries()][Symbol.iterator](),
    keys: () => [...map.keys()][Symbol.iterator](),
    size: () => map.size,
  })
  const facility = {
    /** @param {{name: string, version: number, global?: object, tables?: Record<string, unknown>}} spec */
    async open(spec) {
      if (spec.name !== ktRewindDomainSpec.name) throw new Error(`unexpected domain ${spec.name}`)
      if (sealedVersion !== undefined && spec.version !== sealedVersion) {
        throw Object.assign(
          new Error(`unit '${spec.name}': stored version ${sealedVersion} != expected ${spec.version}`),
          { code: 'version-mismatch' },
        )
      }
      if (sealedVersion === undefined) sealedVersion = spec.version
      const domain = {
        name: spec.name,
        table: (/** @type {string} */ _name) => makeTable(records),
        ...(spec.global === undefined ? {} : {
          global: {
            get: () => globalValue ?? globalValueOf(spec),
            set: async (/** @type {object} */ value) => { globalValue = value },
          },
        }),
        close: async () => {},
      }
      opened.push(domain)
      specVersions.push(spec.version)
      return domain
    },
  }
  return { facility, records, opened, specVersions, globalOf: () => globalValue }
}

/** @param {{global?: {initial?: object}}} spec */
function globalValueOf(spec) {
  return spec.global?.initial ?? null
}

/**
 * 建一个 live Session（create → prepare → flush → enter → announce）。
 * @param {Context} ctx - 组装根。
 * @param {string} id - 显式会话 id。
 * @param {import('@deepseek-ai/dsh-session').SessionHeaderMeta} [meta] - 创建元数据。
 * @returns {Promise<any>} live 会话。
 */
export async function createLiveSession(ctx, id, meta = {}) {
  const sessionId = SessionId(id)
  const sessionData = ctx.get('sessionData')
  if (sessionData === undefined) {
    throw new Error('test harness requires the sessionData service (mount PersistedSessionDataService)')
  }
  const data = await sessionData.create(sessionId, meta, {})
  const session = ctx.sessions.prepare(data, { mode: 'create' })
  await data.flush()
  ctx.effect(function* () {
    const detach = ctx.sessions.enter(session)
    try {
      ctx.sessions.announce(session)
    } catch (error) {
      detach()
      throw error
    }
    yield async () => {
      await data.close().catch(() => {})
      detach()
    }
  }, `test: createLiveSession ${id}`)
  return session
}

/**
 * 组装完整测试上下文。
 * @param {{config?: object, userQuestions?: unknown, approval?: unknown, storageDomain?: boolean | 'late', sessionId?: string, cwd?: string, projections?: boolean, dataDir?: string}} [opts]
 * @returns {Promise<any>} 组装结果。
 */
export async function mountPlugin(opts = {}) {
  const root = new Context()
  /** @type {any[]} */
  const fibers = []
  /** @param {any} plugin @param {unknown} [config] */
  const mount = async (plugin, config) => { fibers.push(await root.plugin(plugin, config)) }
  const { facility, records, opened, specVersions, globalOf } = makeDomainFacility({
    mediumVersion: opts.mediumVersion,
    seedGlobal: opts.seedGlobal,
    seedRecords: opts.seedRecords,
  })
  if (opts.storageDomain !== false && opts.storageDomain !== 'late') root.provide(/** @type {any} */ ('storageDomain'), facility)
  if (opts.userQuestions !== undefined) root.provide(/** @type {any} */ ('userQuestions'), opts.userQuestions)
  if (opts.approval !== undefined) root.provide(/** @type {any} */ ('approval'), opts.approval)
  for (const [serviceName, serviceValue] of Object.entries(opts.services ?? {})) {
    root.provide(/** @type {any} */ (serviceName), serviceValue)
  }
  await mount(SessionStore)
  await mount(PersistedSessionDataService)
  if (opts.projections !== false) await mount(SessionProjectionRegistry)
  await mount(CommandRuntime)
  const plugin = await import('../../index.mjs')
  const dataDir = opts.dataDir ?? opts.config?.dataDir ?? await fs.mkdtemp(path.join(os.tmpdir(), 'kt-rewind-data-'))
  const config = { ...(opts.config ?? {}), dataDir }
  await mount(Object.assign({}, plugin, {
    apply: (/** @type {import('@deepseek-ai/cordis').Context} */ ctx) => plugin.apply(ctx, /** @type {any} */ (config)),
  }))
  if (opts.storageDomain === 'late') root.provide(/** @type {any} */ ('storageDomain'), facility)
  const cwd = opts.cwd ?? path.resolve('/work', 'proj')
  const session = await createLiveSession(root, opts.sessionId ?? 'session-under-test', { cwd })
  const agent = { id: session.id, session }
  let sessionSerial = 0
  return {
    root,
    records,
    opened,
    specVersions,
    globalOf,
    dataDir,
    agent,
    session,
    makeSession: async (dir = cwd) => {
      const s = await createLiveSession(root, `session-${++sessionSerial}`, { cwd: dir })
      return { session: s, agent: { id: s.id, session: s } }
    },
    dispose: async () => {
      for (const fiber of fibers.reverse()) await fiber.dispose()
    },
  }
}

/** 等待一个宏任务（事件/异步链收敛）。 */
export async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
}

/**
 * 等待某会话的检查点记录达到 count 条。
 * @param {Map<string, any>} records - mock 领域记录表。
 * @param {string} sessionId - 会话 id。
 * @param {number} count - 期望条数。
 * @param {number} [timeoutMs] - 超时。
 * @returns {Promise<any[]>} 记录数组（短号升序）。
 */
export async function waitForRecords(records, sessionId, count, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  const read = () => [...records.values()].filter(record => record.sessionId === sessionId).sort((a, b) => (a.short ?? 0) - (b.short ?? 0))
  while (Date.now() < deadline) {
    const rows = read()
    if (rows.length >= count) return rows
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  const rows = read()
  throw new Error(`timed out waiting for ${count} checkpoint records (have ${rows.length})`)
}

/**
 * 追加一条 user/message（默认 surfaceOp append）。
 * @param {any} session - 会话。
 * @param {string} text - 文本。
 * @param {{sourceKind?: string, id?: string, surfaceOp?: any, sourceEventSeqs?: number[]}} [opts] - 选项。
 * @returns {any} 事件。
 */
export function appendUserMessage(session, text, opts = {}) {
  const data = {
    id: opts.id ?? randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: opts.sourceKind ?? 'user' },
  }
  const intent = { surfaceOp: opts.surfaceOp ?? 'append' }
  if (opts.sourceEventSeqs !== undefined) intent.sourceEventSeqs = opts.sourceEventSeqs
  return session.append('user/message', data, intent)
}

/**
 * 追加一条 assistant/message（默认 surfaceOp append）。
 * @param {any} session - 会话。
 * @param {string} text - 文本。
 * @param {{turn?: number, step?: number, id?: string, toolCalls?: Array<{id: string, name: string, arguments: string}>}} [opts] - 选项。
 * @returns {any} 事件。
 */
export function appendAssistantMessage(session, text, opts = {}) {
  const turn = opts.turn ?? 1
  const step = opts.step ?? 1
  const content = []
  if (text !== undefined && text !== null && text !== '') content.push({ type: 'text', text })
  for (const call of opts.toolCalls ?? []) {
    content.push({ type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments })
  }
  return session.append('assistant/message', {
    turn,
    step,
    message: {
      id: opts.id ?? randomUUID(),
      role: 'assistant',
      content,
      source: { kind: 'model', provider: 'test-provider', model: 'test-model' },
    },
    stream: [],
  }, { surfaceOp: 'append' })
}

/**
 * 追加一条 tool/result（默认 surfaceOp append）。
 * @param {any} session - 会话。
 * @param {string} text - 文本。
 * @param {{turn?: number, step?: number, callId?: string, id?: string}} [opts] - 选项。
 * @returns {any} 事件。
 */
export function appendToolResult(session, text, opts = {}) {
  const turn = opts.turn ?? 1
  const step = opts.step ?? 1
  const callId = opts.callId ?? 'call-1'
  return session.append('tool/result', {
    turn,
    step,
    message: {
      id: opts.id ?? randomUUID(),
      role: 'tool',
      source: { kind: 'tool', callId },
      toolCallId: callId,
      content: [{ type: 'text', text }],
      isError: false,
    },
  }, { surfaceOp: 'append' })
}

/**
 * 追加一条 system/message（surface 节点 0 候选）。
 * @param {any} session - 会话。
 * @param {string} text - 文本。
 * @param {{turn?: number, step?: number, id?: string}} [opts] - 选项。
 * @returns {any} 事件。
 */
export function appendSystemMessage(session, text, opts = {}) {
  const turn = opts.turn ?? 1
  const step = opts.step ?? 1
  return session.append('system/message', {
    turn,
    step,
    message: {
      id: opts.id ?? randomUUID(),
      role: 'system',
      content: [{ type: 'text', text }],
      source: { kind: 'system-prompt' },
    },
  }, { surfaceOp: 'append' })
}

/**
 * 追加一个完整闭合轮次：turn/start → step/start →（可选 system）→ user →
 * assistant → tool/result* → step/end → turn/end。
 * @param {any} session - 会话。
 * @param {{turn?: number, userText: string, assistantText?: string, toolTexts?: string[], includeSystem?: boolean, systemText?: string}} opts - 轮次内容。
 * @returns {{turn: number, userEvent: any, assistantEvent?: any, toolEvents: any[]}} 事件引用。
 */
export function runTurn(session, opts) {
  const turn = opts.turn ?? 1
  session.append('turn/start', { turn })
  session.append('step/start', { turn, step: 1 })
  if (opts.includeSystem === true) appendSystemMessage(session, opts.systemText ?? 'You are a helpful assistant.', { turn, step: 1 })
  const userEvent = appendUserMessage(session, opts.userText)
  const toolTexts = opts.toolTexts ?? []
  // 真实会话里工具结果必须对应 assistant 消息里已声明的 tool-call：
  // assistant/message（text + tool-call 块）→ tool/call → tool/result。
  const toolCalls = toolTexts.map((_, index) => ({
    id: `call_${turn}_${index + 1}`,
    name: 'test_tool',
    arguments: JSON.stringify({ index }),
  }))
  let assistantEvent
  if (opts.assistantText !== undefined || toolCalls.length > 0) {
    assistantEvent = appendAssistantMessage(session, opts.assistantText ?? '', { turn, step: 1, toolCalls })
  }
  const toolEvents = []
  for (const [index, toolText] of toolTexts.entries()) {
    const call = toolCalls[index]
    session.append('tool/call', { turn, step: 1, callId: call.id, name: call.name, arguments: call.arguments })
    toolEvents.push(appendToolResult(session, toolText, { turn, step: 1, callId: call.id }))
  }
  session.append('step/end', { turn, step: 1 })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
  return { turn, userEvent, assistantEvent, toolEvents }
}

/**
 * 执行一条斜杠命令，返回归一化结果。
 * @param {any} root - 组装根。
 * @param {any} agent - agent。
 * @param {string} line - 命令行。
 * @returns {Promise<{kind: string, text: string}>} 结果。
 */
export async function executeCommand(root, agent, line) {
  const execution = await root.commands.execute(agent, line, [], new AbortController().signal)
  if (execution === undefined || execution === null) throw new Error(`command did not execute: ${line}`)
  return execution.result
}

/**
 * 模型当前可见消息的文本数组（deriveMessages 投影）。
 * @param {any} session - 会话。
 * @returns {string[]} 每条消息的文本拼接。
 */
export function derivedTexts(session) {
  return session.deriveMessages().map(message =>
    (message.content ?? [])
      .filter(block => block?.type === 'text')
      .map(block => block.text)
      .join(' '),
  )
}
