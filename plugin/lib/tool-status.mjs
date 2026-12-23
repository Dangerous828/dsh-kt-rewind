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

    const mcpActiveCount = rows.filter(r => r.activeForSession).length
    const mcpErrorCount = rows.filter(r => r.mountedStatus === 'error').length
    return {
      sessionId: sid,
      totalTools: tools.length,
      mcpActiveCount,
      mcpTotalCount: rows.length,
      mcpErrorCount,
      servers: rows,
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

  function dispose() {
    if (disposed) return
    disposed = true
    for (const map of denied.values()) {
      for (const entry of map.values()) {
        try { entry.disposer?.() } catch { /* noop */ }
      }
    }
    denied.clear()
  }

  return { getOverview, setServerEnabled, dispose }
}
