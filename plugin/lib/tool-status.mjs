// lib/tool-status.mjs — 对话工具现状查询与单会话 MCP 收回/恢复控制器。
//
// 安全约束：
// - 绝不写任何 patch 文件（不走 contextGuard setMode，只走 enableForSession 与 agent.ctx.tools.restrict）。
// - 「收回」只作用于指定 session：先试 Context Guard 会话级卸载（物理断开按需挂载的 MCP），
//   对仍然可见的全局继承 MCP 工具再用 agent.ctx.tools.restrict({ deny }) 做会话级遮蔽（模型列表与工具执行双层拦截）。
// - 「恢复」精确撤销本会话之前做过的收回：有 disposer 就解除 restrict，原来是会话挂载的再通过 enableForSession 挂回。

const SERVER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/

/** @param {unknown} value */
function normalizeServerName(value) {
  if (typeof value !== 'string') return ''
  const s = value.trim()
  return SERVER_NAME_RE.test(s) ? s : ''
}

export function createToolStatusController({ ctx, getContextGuard, now = () => Date.now() } = {}) {
  /** sessionId -> Map<serverName, { disposer: (() => void) | null, names: string[], wasSessionMounted: boolean, revokedAt: number }> */
  const denied = new Map()
  /** sessionId -> { names: Set<string>, disposer: (() => void) | null, known: Map<string, string> } */
  const disabledTools = new Map()
  let disposed = false

  const contextGuard = () => (typeof getContextGuard === 'function' ? getContextGuard() : null)

  const agentsService = () => {
    try { return ctx.get('agents') } catch { return undefined }
  }

  function findAgent(sessionId) {
    const sid = typeof sessionId === 'string' ? sessionId : ''
    if (!sid) return undefined
    const svc = agentsService()
    if (svc) {
      try {
        const direct = svc.get?.(sid)
        if (direct) return direct
      } catch { /* 尝试 list */ }
      try {
        for (const a of (svc.list?.() || [])) {
          if (!a) continue
          if (String(a.id) === sid || String(a.session?.id) === sid) return a
        }
      } catch { /* noop */ }
    }
    return undefined
  }

  function listAgentTools(agent) {
    if (!agent) return []
    const candidates = [agent.ctx?.tools, ctx.get?.('tools')]
    for (const t of candidates) {
      if (!t || typeof t.getAll !== 'function') continue
      try {
        const list = t.getAll(agent)
        if (Array.isArray(list)) return list
      } catch { /* 尝试下一个 */ }
    }
    return []
  }

  const prefixOf = (serverName) => `mcp__${serverName}__`

  function countByServer(tools, serverName) {
    const prefix = prefixOf(serverName)
    let count = 0
    for (const t of tools) {
      if (typeof t?.name === 'string' && t.name.startsWith(prefix)) count += 1
    }
    return count
  }

  function namesByServer(tools, serverName) {
    const prefix = prefixOf(serverName)
    return tools.map(t => t?.name).filter(n => typeof n === 'string' && n.startsWith(prefix))
  }

  function cgSnapshot(sessionId) {
    const cg = contextGuard()
    if (!cg || typeof cg.getSnapshot !== 'function') return { servers: [] }
    try { return cg.getSnapshot(sessionId) || { servers: [] } } catch { return { servers: [] } }
  }

  function getOverview(sessionId) {
    const sid = String(sessionId || '')
    const cgSnap = cgSnapshot(sid)
    const agent = findAgent(sid)
    const tools = listAgentTools(agent)
    const sessionDeniedMap = denied.get(sid) || new Map()
    const seen = new Set()
    const rows = []

    for (const s of Array.isArray(cgSnap.servers) ? cgSnap.servers : []) {
      const name = String(s?.serverName || '')
      if (!name) continue
      seen.add(name)
      const visibleCount = countByServer(tools, name)
      const cgStatus = s.mountedStatus || 'unmounted'
      rows.push({
        serverName: name,
        displayName: s.displayName || name,
        mode: s.mode || 'auto',
        activeForSession: visibleCount > 0,
        toolCount: visibleCount,
        knownToolCount: s.knownToolCount || s.toolCount || visibleCount,
        estimatedTokens: s.estimatedTokens || 0,
        mountedStatus: cgStatus === 'loading' ? 'mounting' : cgStatus,
        mountError: s.mountError ? String(s.mountError) : null,
        sessionDenied: sessionDeniedMap.has(name),
        managedByContextGuard: true,
      })
    }

    // 补充未被 Context Guard 收录、但本会话模型确实可见的外部 MCP 前缀
    for (const t of tools) {
      const m = /^mcp__(.+)__(.+)$/.exec(String(t?.name || ''))
      if (!m) continue
      const serverPart = m[1]
      if (seen.has(serverPart)) continue
      seen.add(serverPart)
      const cnt = countByServer(tools, serverPart)
      rows.push({
        serverName: serverPart,
        displayName: serverPart,
        mode: 'external',
        activeForSession: cnt > 0,
        toolCount: cnt,
        knownToolCount: cnt,
        estimatedTokens: 0,
        mountedStatus: 'connected',
        mountError: null,
        sessionDenied: sessionDeniedMap.has(serverPart),
        managedByContextGuard: false,
      })
    }

    // 补充本会话已被收回、目前不在可见列表里的项
    for (const [name] of sessionDeniedMap) {
      if (seen.has(name)) continue
      rows.push({
        serverName: name,
        displayName: name,
        mode: 'revoked',
        activeForSession: false,
        toolCount: 0,
        knownToolCount: 0,
        estimatedTokens: 0,
        mountedStatus: 'unmounted',
        mountError: null,
        sessionDenied: true,
        managedByContextGuard: false,
      })
    }

    // 当前可用/异常的排前面，其次按名称稳定排序
    rows.sort((a, b) => {
      const rank = (r) => (r.mountedStatus === 'error' ? 0 : r.activeForSession || r.mountedStatus === 'mounting' ? 1 : 2)
      return rank(a) - rank(b) || a.serverName.localeCompare(b.serverName)
    })

    // 非 MCP 工具现状（含本会话已被本面板禁用的工具）
    const dt = disabledTools.get(sid)
    const disabledNames = dt ? dt.names : new Set()
    const toolMap = new Map()
    for (const t of tools) {
      const name = typeof t?.name === 'string' ? t.name : ''
      if (!name || name.startsWith('mcp__')) continue
      let desc = ''
      if (typeof t.description === 'string') desc = t.description
      else if (Array.isArray(t.description)) desc = t.description.map(b => (b && b.text) || '').join(' ')
      desc = desc.replace(/\s+/g, ' ').trim().slice(0, 200)
      if (dt) dt.known.set(name, desc)
      toolMap.set(name, { name, description: desc, enabled: !disabledNames.has(name) })
    }
    for (const name of disabledNames) {
      if (!toolMap.has(name)) toolMap.set(name, { name, description: (dt && dt.known.get(name)) || '', enabled: false })
    }
    const nonMcpTools = [...toolMap.values()].sort((a, b) => a.name.localeCompare(b.name))

    const mcpActiveCount = rows.filter(r => r.activeForSession).length
    const mcpErrorCount = rows.filter(r => r.mountedStatus === 'error').length
    return {
      sessionId: sid,
      totalTools: tools.length,
      mcpActiveCount,
      mcpTotalCount: rows.length,
      mcpErrorCount,
      servers: rows,
      nonMcpToolCount: nonMcpTools.length,
      nonMcpDisabledCount: nonMcpTools.filter(t => !t.enabled).length,
      tools: nonMcpTools,
    }
  }

  async function revoke(sessionId, serverName) {
    const sid = String(sessionId || '')
    const sname = normalizeServerName(serverName)
    if (!sname) return { ok: false, error: '无效的 MCP 名称' }
    const agent = findAgent(sid)
    const cg = contextGuard()
    const cgServers = Array.isArray(cgSnapshot(sid).servers) ? cgSnapshot(sid).servers : []
    const cgEntry = cgServers.find(s => s?.serverName === sname)
    const wasSessionMounted = Boolean(
      cgEntry && (
        cgEntry.sessionOverride === true ||
        ((cgEntry.mountedStatus === 'connected' || cgEntry.mountedStatus === 'loading') && cgEntry.mode === 'auto')
      ),
    )

    // 1) Context Guard 会话级卸载（只动内存 sessionOverrides 与挂载句柄，不写 patch 文件）
    if (cg && typeof cg.applyAction === 'function') {
      try {
        await cg.applyAction({ action: 'enableForSession', server: sname, sessionId: sid, enabled: false })
      } catch { /* 非 Context Guard 管理的外部 MCP 忽略 */ }
    }

    // 2) 仍然可见的工具（全局继承层）用 agent.ctx.tools.restrict 做会话级遮蔽
    const remainingNames = agent ? namesByServer(listAgentTools(agent), sname) : []
    let existing = denied.get(sid)?.get(sname)
    if (existing?.disposer) {
      try { existing.disposer() } catch { /* noop */ }
    }
    let disposer = null
    if (remainingNames.length > 0 && agent?.ctx?.tools && typeof agent.ctx.tools.restrict === 'function') {
      try {
        disposer = agent.ctx.tools.restrict({ deny: remainingNames })
      } catch { disposer = null }
    }

    if (!denied.has(sid)) denied.set(sid, new Map())
    denied.get(sid).set(sname, {
      disposer: typeof disposer === 'function' ? disposer : null,
      names: remainingNames,
      wasSessionMounted: wasSessionMounted || existing?.wasSessionMounted === true,
      revokedAt: now(),
    })
    return { ok: true, data: getOverview(sid) }
  }

  async function restore(sessionId, serverName) {
    const sid = String(sessionId || '')
    const sname = normalizeServerName(serverName)
    if (!sname) return { ok: false, error: '无效的 MCP 名称' }
    const entry = denied.get(sid)?.get(sname)
    if (entry) {
      if (typeof entry.disposer === 'function') {
        try { entry.disposer() } catch { /* noop */ }
      }
      denied.get(sid).delete(sname)
      if (denied.get(sid).size === 0) denied.delete(sid)
    }

    if (entry ? entry.wasSessionMounted : true) {
      const cg = contextGuard()
      if (cg && typeof cg.applyAction === 'function') {
        try {
          await cg.applyAction({ action: 'enableForSession', server: sname, sessionId: sid, enabled: true })
        } catch (error) {
          return { ok: true, data: getOverview(sid), warning: error?.message ? String(error.message) : '恢复挂载失败' }
        }
      }
    }
    return { ok: true, data: getOverview(sid) }
  }

  async function setServerEnabled(sessionId, serverName, enabled) {
    if (disposed) return { ok: false, error: '控制器已销毁' }
    const sname = normalizeServerName(serverName)
    if (!sname) return { ok: false, error: '无效的 MCP 名称' }
    return enabled ? restore(sessionId, sname) : revoke(sessionId, sname)
  }

  async function setToolEnabled(sessionId, toolName, enabled) {
    if (disposed) return { ok: false, error: '控制器已销毁' }
    const sid = String(sessionId || '')
    const name = typeof toolName === 'string' ? toolName.trim() : ''
    if (!name || name.length > 200) return { ok: false, error: '无效的工具名称' }
    if (name.startsWith('mcp__')) return { ok: false, error: 'MCP 工具请在 MCP 标签页按服务器控制' }
    const agent = findAgent(sid)
    if (!agent || !agent.ctx || !agent.ctx.tools || typeof agent.ctx.tools.restrict !== 'function') {
      return { ok: false, error: '当前会话未找到可用的工具上下文' }
    }
    let rec = disabledTools.get(sid)
    if (!rec) { rec = { names: new Set(), disposer: null, known: new Map() }; disabledTools.set(sid, rec) }
    const prevNames = new Set(rec.names)
    if (enabled) rec.names.delete(name)
    else rec.names.add(name)

    try { rec.disposer?.() } catch { /* noop */ }
    rec.disposer = null
    if (rec.names.size > 0) {
      try {
        rec.disposer = agent.ctx.tools.restrict({ deny: [...rec.names] })
      } catch (error) {
        rec.names = prevNames
        if (prevNames.size > 0) {
          try { rec.disposer = agent.ctx.tools.restrict({ deny: [...prevNames] }) } catch { rec.disposer = null }
        }
        return { ok: false, error: error && error.message ? String(error.message) : '禁用工具失败' }
      }
    }
    if (rec.names.size === 0) disabledTools.delete(sid)
    return { ok: true, data: getOverview(sid) }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    for (const map of denied.values()) {
      for (const entry of map.values()) {
        try { entry.disposer?.() } catch { /* noop */ }
      }
    }
    denied.clear()
    for (const rec of disabledTools.values()) {
      try { rec.disposer?.() } catch { /* noop */ }
    }
    disabledTools.clear()
  }

  return { getOverview, setServerEnabled, setToolEnabled, dispose }
}
