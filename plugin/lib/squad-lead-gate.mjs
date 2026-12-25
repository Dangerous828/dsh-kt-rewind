// lib/squad-lead-gate.mjs — 小队模式（squad）队长执行门禁插件（作为 preset 插件行由 DSH Loader 独立加载）。
//
// 职责单一：只拦截「队长根会话」的直接动手工具。
// 原因：tools/pre-execute 通过 scopeTarget(this.tools, exec.agent) 按 scope 祖先链过滤监听器，
// 挂在本预设插件里的监听器只收 squad 作用域内的调用（恰好就是队长根会话）；而指定
// agentPreset: engineer 派出的子代理挂在 engineer 作用域下，收不到这里的监听。
// 因此「子代理叶子约束 / 子代理去队长化人设兜底」由 Host 层的 lib/squad-mode.mjs 全局挂载。

export const name = 'squad-lead-gate'

/** 队长根会话禁用的直接执行工具（单一事实源：门禁 config、persona 文案、测试共用）。 */
export const SQUAD_LEAD_DENY_TOOLS = Object.freeze([
  'bash',
  'pwsh',
  'write',
  'edit',
  'apply_patch',
  'cua_run_code',
])

function depthOf(agent, header) {
  const headerDepth = Number.isSafeInteger(header?.delegationDepth) ? header.delegationDepth : 0
  const runtimeDepth = Number.isSafeInteger(agent?.options?.subagentDepth) ? agent.options.subagentDepth : 0
  return Math.max(headerDepth, runtimeDepth)
}

/** 小队队长根会话：depth 为 0 且不是其他会话派生出来的（排除子代理/Team 队友）。 */
export function isRootLead(agent) {
  if (!agent || !agent.session || !agent.session.header) return false
  const header = agent.session.header
  return depthOf(agent, header) === 0 && !header.parentSession
}

function currentPresetId(ctx, agent) {
  try {
    const presets = ctx.get('agentPresets')
    return presets && typeof presets.composedPreset === 'function'
      ? presets.composedPreset(agent.ctx)
      : undefined
  } catch {
    return undefined
  }
}

export function leadDenyReason(toolName) {
  return [
    `队长执行门禁：小队模式下根会话禁止直接调用 ${toolName}（运行层已拦截，重试只会继续报错，也不要换其他工具绕过）。`,
    '你是队长，请把这一步写进自包含工单用 subagent 派给子代理执行（子代理拥有完整写码与 shell 工具）。',
    '若只是为了确认文件位置以写工单，可用 read/grep/glob 做 1–2 次只读查看；查原因、改代码、跑构建测试全部交给子代理。',
  ].join(' ')
}

export function apply(ctx, config = {}) {
  const leadGateEnabled = config.leadGate !== false
  const denyTools = new Set(
    Array.isArray(config.denyTools) && config.denyTools.length > 0
      ? config.denyTools
      : SQUAD_LEAD_DENY_TOOLS,
  )
  if (!leadGateEnabled) return

  ctx.on('tools/pre-execute', (exec, next) => {
    try {
      const agent = exec?.agent
      if (!agent || !isRootLead(agent)) return next()
      if (currentPresetId(ctx, agent) === 'squad' && denyTools.has(exec.name)) {
        return { kind: 'deny', reason: leadDenyReason(exec.name) }
      }
    } catch (error) {
      ctx.logger?.warn?.(`squad-lead-gate: pre-execute check failed: ${String(error)}`)
    }
    return next()
  })
}

export default { name, apply }
