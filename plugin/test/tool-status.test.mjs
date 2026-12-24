import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createToolStatusController } from '../lib/tool-status.mjs'

function makeFakeHarness() {
  const baseTools = [
    { name: 'bash', description: 'Run shell command' },
    { name: 'mcp__figma__get_code' },
    { name: 'mcp__figma__screenshot' },
    { name: 'mcp__extra_srv__run' },
  ]
  const hiddenNames = new Set()
  const sessionUnmounted = new Set()
  const restrictCalls = []
  const cgActions = []
  const agentTools = {
    getAll: () => baseTools.filter(t => !hiddenNames.has(t.name) && !sessionUnmounted.has(t.name)),
    restrict: ({ deny }) => {
      restrictCalls.push(deny)
      for (const n of deny) hiddenNames.add(n)
      return () => { for (const n of deny) hiddenNames.delete(n) }
    },
  }
  const agent = { id: 's-1', session: { id: 's-1' }, ctx: { tools: agentTools } }
  let cgServers = [
    { serverName: 'figma', displayName: 'Figma', mode: 'auto', toolCount: 2, knownToolCount: 2, mountedStatus: 'connected', sessionOverride: true, restartRequired: false },
    { serverName: 'unmounted-one', displayName: 'Unmounted', mode: 'auto', toolCount: 5, knownToolCount: 5, mountedStatus: 'unmounted', sessionOverride: false },
  ]
  const contextGuard = {
    getSnapshot: () => ({ servers: cgServers.map(s => ({ ...s })) }),
    applyAction: async (op) => {
      cgActions.push(op)
      if (op.action === 'enableForSession') {
        const sv = cgServers.find(x => x.serverName === op.server)
        if (sv && !op.enabled) {
          sv.mountedStatus = 'unmounted'; sv.sessionOverride = false
          for (const t of baseTools) if (t.name.startsWith("mcp__" + op.server + "__")) sessionUnmounted.add(t.name)
        } else if (sv && op.enabled) {
          sv.mountedStatus = 'connected'; sv.sessionOverride = true
          for (const t of baseTools) if (t.name.startsWith("mcp__" + op.server + "__")) sessionUnmounted.delete(t.name)
        }
      }
      return {}
    },
  }
  const ctx = {
    get(name) {
      if (name === 'agents') return { get: (id) => (id === 's-1' ? agent : undefined), list: () => [agent] }
      if (name === 'tools') return { getAll: () => baseTools }
      return undefined
    },
  }
  const ctrl = createToolStatusController({ ctx, getContextGuard: () => contextGuard })
  return { ctrl, baseTools, hiddenNames, restrictCalls, cgActions, agentTools, setCgServers: (v) => { cgServers = v } }
}

describe('tool-status controller', () => {
  it('汇总本会话可见工具数、MCP 可见状态，并合并外部 MCP 前缀，活跃排前面', () => {
    const h = makeFakeHarness()
    const ov = h.ctrl.getOverview('s-1')
    assert.equal(ov.totalTools, 4)
    assert.equal(ov.mcpTotalCount, 3)
    assert.equal(ov.mcpActiveCount, 2)
    const figma = ov.servers.find(s => s.serverName === 'figma')
    assert.equal(figma.activeForSession, true)
    assert.equal(figma.toolCount, 2)
    const extra = ov.servers.find(s => s.serverName === 'extra_srv')
    assert.equal(extra.activeForSession, true)
    assert.equal(extra.mode, 'external')
    assert.equal(ov.servers[ov.servers.length - 1].serverName, 'unmounted-one')
  })

  it('收回外部/全局 MCP：调用 contextGuard 卸载并加会话级 restrict 遮罩；恢复解除遮罩且不重新乱挂载', async () => {
    const h = makeFakeHarness()
    const r = await h.ctrl.setServerEnabled('s-1', 'extra_srv', false)
    assert.equal(r.ok, true)
    assert.deepEqual(h.cgActions[0], { action: 'enableForSession', server: 'extra_srv', sessionId: 's-1', enabled: false })
    assert.deepEqual(h.restrictCalls[0], ['mcp__extra_srv__run'])
    const ov = r.data.servers.find(s => s.serverName === 'extra_srv')
    assert.equal(ov.activeForSession, false)
    assert.equal(ov.sessionDenied, true)

    const restore = await h.ctrl.setServerEnabled('s-1', 'extra_srv', true)
    assert.equal(restore.ok, true)
    const back = restore.data.servers.find(s => s.serverName === 'extra_srv')
    assert.equal(back.activeForSession, true)
    assert.equal(back.sessionDenied, false)
    // 外部 MCP 原来不是会话挂载的，恢复时不应额外触发 enableForSession enabled:true
    assert.equal(h.cgActions.filter(a => a.action === 'enableForSession' && a.enabled === true).length, 0)
  })

  it('收回会话挂载的 auto MCP：物理卸载且不额外 restrict；恢复时重新 enableForSession 挂载', async () => {
    const h = makeFakeHarness()
    // 模拟会话卸载后工具消失、再挂载恢复
    const origApply = h.ctrl
    const r = await origApply.setServerEnabled('s-1', 'figma', false)
    assert.equal(r.ok, true)
    const figmaAfter = r.data.servers.find(s => s.serverName === 'figma')
    assert.equal(figmaAfter.activeForSession, false)
    assert.equal(figmaAfter.sessionDenied, true)
    assert.deepEqual(h.restrictCalls, [], '会话挂载已物理卸载后不再残留遮罩')

    const r2 = await origApply.setServerEnabled('s-1', 'figma', true)
    assert.equal(h.cgActions.some(a => a.action === 'enableForSession' && a.server === 'figma' && a.enabled === true), true)
    assert.equal(r2.data.servers.find(s => s.serverName === 'figma').activeForSession, true)
  })

  it('参数校验与 dispose 清理', async () => {
    const h = makeFakeHarness()
    assert.equal((await h.ctrl.setServerEnabled('s-1', 'bad name!', false)).ok, false)
    await h.ctrl.setServerEnabled('s-1', 'extra_srv', false)
    h.ctrl.dispose()
    assert.equal(h.hiddenNames.size, 0, 'dispose 释放所有 restrict 遮罩')
    assert.equal((await h.ctrl.setServerEnabled('s-1', 'extra_srv', false)).ok, false)
  })
})

describe('tool-status non-MCP tools tab', () => {
  it('getOverview 返回非 MCP tools 列表且不含 mcp__ 项', () => {
    const h = makeFakeHarness()
    const ov = h.ctrl.getOverview('s-1')
    assert.equal(Array.isArray(ov.tools), true)
    assert.equal(ov.tools.some(t => t.name === 'bash'), true)
    assert.equal(ov.tools.some(t => t.name.startsWith('mcp__')), false)
    assert.equal(ov.tools[0].enabled, true)
  })

  it('禁用与启用单个非 MCP 工具：仅当前会话生效且可恢复，dispose 释放遮罩', async () => {
    const h = makeFakeHarness()
    const off = await h.ctrl.setToolEnabled('s-1', 'bash', false)
    assert.equal(off.ok, true)
    assert.equal(off.data.tools.find(t => t.name === 'bash').enabled, false)
    assert.equal(h.baseTools.filter(t => !h.hiddenNames.has(t.name)).some(t => t.name === 'bash'), false)

    const on = await h.ctrl.setToolEnabled('s-1', 'bash', true)
    assert.equal(on.ok, true)
    assert.equal(on.data.tools.find(t => t.name === 'bash').enabled, true)
    assert.equal(h.baseTools.some(t => t.name === 'bash'), true)

    await h.ctrl.setToolEnabled('s-1', 'bash', false)
    h.ctrl.dispose()
    assert.equal(h.hiddenNames.size, 0)
  })

  it('拒绝通过非 MCP 接口禁用 mcp__ 工具', async () => {
    const h = makeFakeHarness()
    const r = await h.ctrl.setToolEnabled('s-1', 'mcp__figma__get_code', false)
    assert.equal(r.ok, false)
  })
})
