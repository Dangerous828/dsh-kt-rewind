// lib/context-guard.mjs — 上下文守护（Context Guard）宿主核心（真按需挂载 / 卸载版）。
//
// 不使用 tools.restrict 遮罩：
// - 按 defaultMode / modeExplicit 推导每个 server 的 effectiveMode（auto / keep / ask）。
// - effectiveMode === 'auto' 且可独立管理（patch 中有 dsh-mcp-client insert 或已存 config）的 server：
//   完整捕获 config 进 state.servers[name].config（含 command/args/env/url/headers 等），从所在 patch 文件
//   （home 或 profile cordis.patch.yml）的 insert 撤下，并通过 Loader Entry `update({ disabled: true })` 卸载全局实例。
//   Figma managed 块保留注释 token/expires/refresh 与 `- insert: []`，兼容官方 readFigmaStatus。
// - 真正用到时通过 `agent.ctx.plugin(McpClientPlugin, resolvedConfig)` 只挂载到当前对话 agent 的作用域，
//   用完 `await handle.dispose()` 彻底卸载，支持并发去重与闲置自动卸载。
// - 持久化在 <dataDir>/context-guard.json（tmp + rename 原子写）。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import YAML, { parseDocument } from 'yaml'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { messageOf } from './errors.mjs'
import { extractUserMessageText } from './checkpoints.mjs'

export const LOAD_MCP_TOOL_NAME = 'kt_load_mcp_tools'
const VALID_MODES = new Set(['keep', 'auto', 'ask'])
const DISPLAY_NAME_MAP = { figma: 'Figma' }
const MCP_PLUGIN_NAME = '@deepseek-ai/dsh-mcp-client'
const FIGMA_MARK_START = '# --- figma-mcp managed (auto-generated; do not edit) ---'
const FIGMA_MARK_END = '# --- end figma-mcp managed ---'
const FIGMA_DEFAULT_URL = 'https://mcp.figma.com/mcp'
const DEFAULT_IDLE_UNLOAD_MINUTES = 30

const isAsciiText = (value) => [...String(value)].every(ch => ch.codePointAt(0) <= 0x7f)

const normalizeTriggers = (value, fallback = []) => {
  const source = Array.isArray(value) ? value : fallback
  const out = []
  for (const item of source) {
    if (typeof item !== 'string') continue
    const kw = item.trim().toLowerCase()
    if (kw === '') continue
    if (kw.length < 2 && isAsciiText(kw)) continue
    if (!out.includes(kw)) out.push(kw)
  }
  return out
}

const defaultTriggers = (serverName) => {
  const full = String(serverName ?? '').trim().toLowerCase()
  if (!full) return []
  const out = [full]
  const first = full.split('_')[0]
  if (first && first !== full && first.length >= 2) out.push(first)
  return out
}

const triggerMatches = (textLower, keyword) => {
  const kw = String(keyword ?? '').trim().toLowerCase()
  if (kw === '') return false
  if (!isAsciiText(kw)) return textLower.includes(kw)
  if (kw.length < 2) return false
  const escaped = kw.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  return new RegExp(`(?<![a-z0-9_])${escaped}(?![a-z0-9_])`, 'u').test(textLower)
}

const displayNameOf = (serverName) => {
  if (DISPLAY_NAME_MAP[serverName]) return DISPLAY_NAME_MAP[serverName]
  return serverName.charAt(0).toUpperCase() + serverName.slice(1)
}

function normalizeServerName(input) {
  if (typeof input !== 'string') return ''
  const text = input.trim()
  const fullMatch = /^mcp__(.+?)__(.+)$/u.exec(text)
  if (fullMatch) return fullMatch[1]
  if (text.startsWith('mcp__') && text.endsWith('__')) return text.slice(5, -2).trim()
  return text
}

/**
 * 从 cordis.patch.yml 文本解析非注释行里的 serverName。
 * @param {string} text - YAML 原文。
 * @returns {string[]}
 */
export function parsePatchServerNames(text) {
  const found = []
  const raw = String(text ?? '')
  if (!raw.trim()) return found
  try {
    const doc = parseDocument(raw, { logLevel: 'silent', uniqueKeys: false })
    const visit = (node) => {
      if (!node || typeof node !== 'object') return
      if ('key' in node && 'value' in node) {
        if (node.key && node.key.value === 'serverName') {
          const val = node.value && typeof node.value.value === 'string' ? node.value.value : ''
          if (/^[A-Za-z0-9][A-Za-z0-9_-]*$/u.test(val) && !found.includes(val)) found.push(val)
        }
        visit(node.key)
        visit(node.value)
        return
      }
      if (Array.isArray(node.items)) {
        for (const item of node.items) visit(item)
      }
    }
    visit(doc.contents)
  } catch {
    // 解析失败时返回已发现的名字
  }
  return found
}

/**
 * 解析当前 profile 名：--profile xxx / --profile=xxx → DSH_PROFILE → 'desktop'。
 * @param {string[]} [argv] - process.argv。
 * @param {Record<string, any>} [env] - 环境变量。
 * @returns {string}
 */
export function resolveProfileName(argv = process.argv, env = process.env) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--profile' && typeof argv[i + 1] === 'string' && argv[i + 1].trim() !== '') {
      return argv[i + 1].trim()
    }
    if (typeof arg === 'string' && arg.startsWith('--profile=')) {
      const value = arg.slice('--profile='.length).trim()
      if (value !== '') return value
    }
  }
  if (env && typeof env.DSH_PROFILE === 'string' && env.DSH_PROFILE.trim() !== '') return env.DSH_PROFILE.trim()
  return 'desktop'
}

const writeJsonAtomicSync = (target, value) => {
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
  const text = `${JSON.stringify(value, null, 2)}\n`
  try {
    fs.writeFileSync(tmp, text, 'utf8')
    fs.renameSync(tmp, target)
    return text
  } finally {
    try {
      if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true })
    } catch {
      // 忽略临时文件清理失败
    }
  }
}

const clonePlain = (value) => {
  if (value === undefined) return undefined
  return JSON.parse(JSON.stringify(value))
}

const extractBearerToken = (authHeader) => {
  if (typeof authHeader !== 'string') return ''
  const m = /^Bearer\s+(\S+)$/iu.exec(authHeader.trim())
  return m ? m[1] : ''
}

const hashText = (text) => createHash('sha256').update(String(text)).digest('hex')

const shortenPath = (filePath) => {
  const homePrefix = os.homedir() + path.sep
  return typeof filePath === 'string' && filePath.startsWith(homePrefix) ? `~/${filePath.slice(homePrefix.length)}` : String(filePath)
}

/**
 * 创建 Context Guard 实例。
 * @param {{ctx: any, dataDir: string, logger?: any, warn?: (msg: string) => void, patchFilePath?: string | null, patchFilePaths?: string[], watch?: boolean}} deps - 依赖。
 * @returns {any} guard 句柄。
 */
export function createContextGuard({ ctx, dataDir, logger, warn: warnOpt, patchFilePath, patchFilePaths, watch = true } = {}) {
  if (!ctx || typeof ctx !== 'object') throw new Error('createContextGuard requires ctx')
  const dshHome = process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh')
  const rootDir = typeof dataDir === 'string' && dataDir.trim() !== ''
    ? dataDir
    : path.join(dshHome, 'kt-rewind')
  const storePath = path.join(rootDir, 'context-guard.json')

  // patch 文件列表：显式 patchFilePaths > patchFilePath（null 表示禁用 patch）> 默认 [home, profile(若存在)]
  const computeDefaultPatchPaths = () => {
    const homePatch = path.join(dshHome, 'cordis.patch.yml')
    const profilePatch = path.join(dshHome, 'profiles', resolveProfileName(), 'cordis.patch.yml')
    const list = [homePatch]
    if (fs.existsSync(profilePatch)) list.push(profilePatch)
    return [...new Set(list)]
  }
  let patchPaths
  if (Array.isArray(patchFilePaths)) {
    patchPaths = patchFilePaths.filter(p => typeof p === 'string' && p.trim() !== '')
  } else if (patchFilePath === null) {
    patchPaths = []
  } else if (typeof patchFilePath === 'string' && patchFilePath.trim() !== '') {
    patchPaths = [patchFilePath]
  } else {
    patchPaths = computeDefaultPatchPaths()
  }
  patchPaths = [...new Set(patchPaths)]

  const logWarn = (msg) => {
    try {
      if (typeof warnOpt === 'function') warnOpt(msg)
      else if (typeof logger?.warn === 'function') logger.warn(msg)
    } catch {
      // logger 不可用时静默
    }
  }

  let state = {
    version: 2,
    enabled: true,
    askOnSession: true,
    minTools: 10,
    idleUnloadMinutes: DEFAULT_IDLE_UNLOAD_MINUTES,
    defaultMode: 'auto',
    servers: {},
  }
  /** @type {Map<string, {count: number, estimatedTokens: number}>} */
  const toolStatsCache = new Map()

  const resetStateToDefault = () => {
    state = {
      version: 2,
      enabled: true,
      askOnSession: true,
      minTools: 10,
      idleUnloadMinutes: DEFAULT_IDLE_UNLOAD_MINUTES,
      defaultMode: 'auto',
      servers: {},
    }
    toolStatsCache.clear()
  }

  const loadState = (preloadedText) => {
    let text = preloadedText
    if (text === undefined) {
      try {
        text = fs.readFileSync(storePath, 'utf8')
      } catch (error) {
        if (/** @type {{code?: string}} */ (error).code !== 'ENOENT') {
          logWarn(`context-guard state read failed: ${messageOf(error)}`)
        }
        return
      }
    }
    try {
      const parsed = JSON.parse(text)
      if (!parsed || typeof parsed !== 'object') return
      if (typeof parsed.enabled === 'boolean') state.enabled = parsed.enabled
      if (typeof parsed.askOnSession === 'boolean') state.askOnSession = parsed.askOnSession
      if (Number.isFinite(parsed.minTools) && parsed.minTools >= 0) state.minTools = Math.floor(parsed.minTools)
      if (Number.isFinite(parsed.idleUnloadMinutes) && parsed.idleUnloadMinutes >= 0) {
        state.idleUnloadMinutes = Math.floor(parsed.idleUnloadMinutes)
      }
      if (VALID_MODES.has(parsed.defaultMode)) state.defaultMode = parsed.defaultMode
      const rawServers = parsed.servers && typeof parsed.servers === 'object' ? parsed.servers : {}
      for (const [rawName, rawCfg] of Object.entries(rawServers)) {
        const name = normalizeServerName(rawName)
        if (!name || !rawCfg || typeof rawCfg !== 'object') continue
        const entry = {
          mode: VALID_MODES.has(rawCfg.mode) ? rawCfg.mode : 'ask',
          modeExplicit: typeof rawCfg.modeExplicit === 'boolean' ? rawCfg.modeExplicit : rawCfg.mode === 'keep',
          triggers: normalizeTriggers(rawCfg.triggers, defaultTriggers(name)),
          acknowledged: rawCfg.acknowledged === true,
          updatedAt: Number.isFinite(rawCfg.updatedAt) ? rawCfg.updatedAt : Date.now(),
        }
        if (rawCfg.config && typeof rawCfg.config === 'object' && !Array.isArray(rawCfg.config)) {
          entry.config = clonePlain(rawCfg.config)
        }
        if (typeof rawCfg.patchEntryId === 'string' && rawCfg.patchEntryId !== '') entry.patchEntryId = rawCfg.patchEntryId
        if (typeof rawCfg.patchFile === 'string' && rawCfg.patchFile !== '') entry.patchFile = rawCfg.patchFile
        if (typeof rawCfg.managedInPatch === 'boolean') entry.managedInPatch = rawCfg.managedInPatch
        if (typeof rawCfg.restartRequired === 'boolean') entry.restartRequired = rawCfg.restartRequired
        if (typeof rawCfg.figmaExpiresAt === 'string') entry.figmaExpiresAt = rawCfg.figmaExpiresAt
        if (typeof rawCfg.figmaRefreshB64 === 'string') entry.figmaRefreshB64 = rawCfg.figmaRefreshB64
        if (Number.isFinite(rawCfg.lastKnownToolCount) && rawCfg.lastKnownToolCount >= 0) {
          entry.lastKnownToolCount = Math.floor(rawCfg.lastKnownToolCount)
        }
        state.servers[name] = entry
      }
    } catch (error) {
      logWarn(`context-guard state parse failed (using defaults): ${messageOf(error)}`)
      resetStateToDefault()
    }
  }

  let lastPersistedHash = null
  const noteStoreFingerprint = () => {
    try {
      lastPersistedHash = hashText(fs.readFileSync(storePath, 'utf8'))
    } catch (error) {
      if (/** @type {{code?: string}} */ (error).code === 'ENOENT') lastPersistedHash = null
    }
  }

  const persist = () => {
    const text = writeJsonAtomicSync(storePath, {
      version: 2,
      enabled: state.enabled,
      askOnSession: state.askOnSession,
      minTools: state.minTools,
      idleUnloadMinutes: state.idleUnloadMinutes,
      defaultMode: state.defaultMode,
      servers: state.servers,
    })
    lastPersistedHash = hashText(text)
  }

  /** 磁盘 state 被外部更新（内容哈希变化）时重新读入内存；文件被删时回到默认 state。 */
  const reloadStateIfExternallyModified = () => {
    if (disposed) return
    let text
    try {
      text = fs.readFileSync(storePath, 'utf8')
    } catch (error) {
      if (/** @type {{code?: string}} */ (error).code === 'ENOENT') {
        if (lastPersistedHash !== null || Object.keys(state.servers).length > 0 || state.defaultMode !== 'auto') {
          resetStateToDefault()
        }
        lastPersistedHash = null
        return
      }
      logWarn(`context-guard state reload read failed: ${messageOf(error)}`)
      return
    }
    const hash = hashText(text)
    if (lastPersistedHash !== null && hash === lastPersistedHash) return
    resetStateToDefault()
    loadState(text)
    lastPersistedHash = hash
  }

  loadState()
  noteStoreFingerprint()

  /** @type {Map<string, Set<string>>} */
  const sessionOverrides = new Map()
  /** @type {Map<string, Map<string, {handle?: any, status: 'loading'|'connected'|'error', toolCount: number, mountedAt: number, lastUsedAt: number, error?: string, loadedTools?: string[], promise?: Promise<any>}>>} */
  const sessionMounts = new Map()
  /** @type {Map<string, any>} */
  const extraAgents = new Map()
  /** @type {Array<() => void>} */
  const cleanups = []
  let disposed = false
  let disposePromise = null
  let cachedMcpClientPlugin = null
  let writingPatch = false
  /** @type {Array<import('node:fs').FSWatcher>} */
  const patchWatchers = []
  let watchDebounceTimer = null
  let idleTimer = null
  let stateChain = Promise.resolve()
  let stateTaskDepth = 0
  const enqueueStateTask = (fn) => {
    if (stateTaskDepth > 0) return Promise.resolve().then(fn)
    const run = async () => {
      stateTaskDepth += 1
      try {
        reloadStateIfExternallyModified()
        return await fn()
      } finally {
        stateTaskDepth -= 1
      }
    }
    stateChain = stateChain.then(run, run)
    return stateChain
  }

  const getService = (name) => {
    try {
      if (typeof ctx.get === 'function') {
        const value = ctx.get(name)
        if (value !== undefined && value !== null) return value
      }
    } catch {
      // 继续走属性兜底
    }
    try {
      return ctx[name]
    } catch {
      return undefined
    }
  }

  const sessionIdOfAgent = (agent) => {
    const id = agent?.session?.id ?? agent?.id ?? agent?.sessionId
    return id === undefined || id === null ? '' : String(id)
  }

  const findAgentBySessionId = (sessionId, rawId) => {
    const svc = getService('agents')
    if (svc && typeof svc.get === 'function') {
      for (const key of [rawId, sessionId]) {
        if (key === undefined || key === null) continue
        try {
          const hit = svc.get(key)
          if (hit) return hit
        } catch {
          // 尝试下一个 key
        }
      }
    }
    const fromExtra = extraAgents.get(sessionId)
    if (fromExtra) return fromExtra
    if (svc && typeof svc.list === 'function') {
      try {
        for (const a of svc.list()) if (sessionIdOfAgent(a) === sessionId) return a
      } catch { /* ignore */ }
    }
    if (svc && typeof svc.values === 'function') {
      try {
        for (const a of svc.values()) if (sessionIdOfAgent(a) === sessionId) return a
      } catch { /* ignore */ }
    }
    return undefined
  }

  const safeGetAll = (toolsObj, scope) => {
    if (!toolsObj || typeof toolsObj.getAll !== 'function') return undefined
    try {
      const res = toolsObj.getAll(scope)
      if (Array.isArray(res)) return res
      if (res && typeof res[Symbol.iterator] === 'function') return [...res]
    } catch {
      // 尝试无参调用
    }
    try {
      const res = toolsObj.getAll()
      if (Array.isArray(res)) return res
      if (res && typeof res[Symbol.iterator] === 'function') return [...res]
    } catch {
      return undefined
    }
    return undefined
  }

  const listAgentTools = (agent) => {
    const fromAgent = safeGetAll(agent?.ctx?.tools, agent)
    if (Array.isArray(fromAgent)) return fromAgent
    const fromGlobal = safeGetAll(getService('tools'), agent)
    if (Array.isArray(fromGlobal)) return fromGlobal
    return []
  }

  const listGlobalTools = () => {
    const fromGlobal = safeGetAll(getService('tools'), undefined)
    if (Array.isArray(fromGlobal)) return fromGlobal
    return []
  }

  const filterPrefixTools = (tools, serverName) => {
    const prefix = `mcp__${serverName}__`
    return tools.filter(t => typeof t?.name === 'string' && t.name.startsWith(prefix))
  }

  const estimateTokens = (tools, serverName) => {
    if (tools.length === 0) return 0
    let estimatedTokens
    try {
      const jsonLen = JSON.stringify(tools).length
      estimatedTokens = Math.ceil(jsonLen / 4)
    } catch {
      estimatedTokens = 0
    }
    toolStatsCache.set(serverName, { count: tools.length, estimatedTokens })
    return estimatedTokens
  }

  // ---------- patch 多文件读取 / 写入 ----------

  const readPatchTextAt = (filePath) => {
    if (!filePath) return ''
    try {
      return fs.readFileSync(filePath, 'utf8')
    } catch (error) {
      if (/** @type {{code?: string}} */ (error).code !== 'ENOENT') {
        logWarn(`context-guard patch read failed (${filePath}): ${messageOf(error)}`)
      }
      return ''
    }
  }

  const backedUpPatchFiles = new Set()
  /** 记录本进程写出的 patch 内容，fs.watch 事件到达时据此跳过自写触发的 reconcile。 */
  const ownPatchWrites = new Map()
  const writePatchTextAtomic = (filePath, nextText) => {
    if (!filePath) return
    const dir = path.dirname(filePath)
    fs.mkdirSync(dir, { recursive: true })
    if (!backedUpPatchFiles.has(filePath) && fs.existsSync(filePath)) {
      try {
        const backupDir = path.join(rootDir, 'backups')
        fs.mkdirSync(backupDir, { recursive: true })
        let backupPath = path.join(backupDir, `cordis.patch.yml.${Date.now()}.bak`)
        let counter = 0
        while (fs.existsSync(backupPath)) {
          counter += 1
          backupPath = path.join(backupDir, `cordis.patch.yml.${Date.now()}-${counter}.bak`)
        }
        fs.copyFileSync(filePath, backupPath)
        backedUpPatchFiles.add(filePath)
      } catch (error) {
        logWarn(`context-guard patch backup failed: ${messageOf(error)}`)
      }
    }
    const tmp = path.join(dir, `.cordis.patch.yml.kt-guard-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`)
    writingPatch = true
    try {
      fs.writeFileSync(tmp, nextText, 'utf8')
      fs.renameSync(tmp, filePath)
      ownPatchWrites.set(filePath, nextText)
    } finally {
      writingPatch = false
      try { if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true }) } catch { /* ignore */ }
    }
  }

  /**
   * 提取文本里所有 dsh-mcp-client 的真实 insert 项（忽略注释与非 insert 条目）。
   */
  const collectPatchMcpEntries = (text, filePath) => {
    const out = []
    if (!text || !text.trim()) return out
    try {
      const parsed = YAML.parse(text, { logLevel: 'silent' })
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (!Array.isArray(item?.insert)) continue
          for (const pluginItem of item.insert) {
            const serverName = pluginItem?.config?.serverName
            if (typeof serverName !== 'string' || serverName === '') continue
            if (pluginItem?.name !== MCP_PLUGIN_NAME) continue
            const entry = { serverName, config: clonePlain(pluginItem.config) }
            if (filePath) entry.filePath = filePath
            if (typeof pluginItem.id === 'string' && pluginItem.id !== '') entry.id = pluginItem.id
            out.push(entry)
          }
        }
      }
    } catch (error) {
      logWarn(`context-guard patch YAML parse failed (${filePath || ''}): ${messageOf(error)}`)
    }
    return out
  }

  const collectAllPatchMcpEntries = () => {
    const out = []
    for (const filePath of patchPaths) {
      const text = readPatchTextAt(filePath)
      if (text) out.push(...collectPatchMcpEntries(text, filePath))
    }
    return out
  }

  const findManagedBlockBounds = (lines) => {
    const openIdx = lines.findIndex(line => line.includes(FIGMA_MARK_START))
    if (openIdx === -1) return null
    const closeIdx = lines.findIndex((line, idx) => idx > openIdx && line.includes(FIGMA_MARK_END))
    if (closeIdx === -1) return null
    return { openIdx, closeIdx }
  }

  const readFigmaMetaFromText = (text) => {
    if (!text) return {}
    const lines = String(text).split('\n')
    const bounds = findManagedBlockBounds(lines)
    if (!bounds) return {}
    return parseManagedBlockMeta(lines.slice(bounds.openIdx + 1, bounds.closeIdx).join('\n'))
  }

  /**
   * 只解析受管块内部的元数据与 figma insert 节点，不扫描整份 patch 的其它 server。
   */
  const parseManagedBlockMeta = (blockText) => {
    const meta = {}
    const exp = /^\s*#\s*figma-token-expires:\s*(\S+)\s*$/mu.exec(blockText)
    if (exp) meta.expiresAt = exp[1]
    const ref = /^\s*#\s*figma-refresh-b64:\s*(\S+)\s*$/mu.exec(blockText)
    if (ref) meta.refreshB64 = ref[1]
    try {
      const parsed = YAML.parse(blockText, { logLevel: 'silent' })
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (!Array.isArray(item?.insert)) continue
          for (const pluginItem of item.insert) {
            if (pluginItem?.name !== MCP_PLUGIN_NAME) continue
            const cfg = pluginItem?.config
            if (!cfg || cfg.serverName !== 'figma') continue
            if (typeof cfg.url === 'string' && cfg.url) meta.url = cfg.url
            const token = extractBearerToken(cfg.headers?.Authorization)
            if (token) meta.token = token
          }
        }
      }
    } catch {
      // 块内 YAML 无法解析时仅保留注释元数据
    }
    if (!meta.token) {
      const auth = /^\s*#\s*Authorization:\s*Bearer\s+(\S+)\s*$/mu.exec(blockText)
      if (auth) meta.token = auth[1]
    }
    return meta
  }

  const recoverConfigFromPatchText = (text, serverName) => {
    if (!text || !serverName) return undefined
    const meta = readFigmaMetaFromText(text)
    if (!meta.token) return undefined
    const prevUrl = state.servers[serverName]?.config?.url
    const url = meta.url || prevUrl || (serverName === 'figma' ? FIGMA_DEFAULT_URL : undefined)
    if (!url) return undefined
    return {
      serverName,
      transport: 'streamable-http',
      url,
      headers: { Authorization: `Bearer ${meta.token}` },
    }
  }

  const mergeConfig = (prev, next) => {
    const base = prev && typeof prev === 'object' ? clonePlain(prev) : {}
    if (!next || typeof next !== 'object') return base
    const merged = { ...base, ...clonePlain(next) }
    if (base.headers || next.headers) merged.headers = { ...base.headers, ...clonePlain(next.headers) }
    return merged
  }

  const findLoaderMcpEntryConfig = (serverName) => {
    for (const entry of listLoaderEntries()) {
      try {
        if (entry?.options?.name !== MCP_PLUGIN_NAME) continue
        if (entry?.options?.config?.serverName !== serverName) continue
        const result = { config: clonePlain(entry.options.config) }
        if (typeof entry.options.id === 'string') result.id = entry.options.id
        return result
      } catch { /* ignore */ }
    }
    return undefined
  }

  /**
   * 从所有 patch 文件捕获/恢复 config 到 state（同步；patch insert 缺失时回退 loader entry 内存 config）。返回是否有字段更新。
   */
  const syncConfigFromPatchToState = (serverNames) => {
    if (patchPaths.length === 0 || serverNames.length === 0) return false
    const allEntries = collectAllPatchMcpEntries()
    let changed = false
    for (const name of serverNames) {
      const cfg = state.servers[name]
      if (!cfg) continue
      const candidates = allEntries.filter(e => e.serverName === name)
      const found = (cfg.patchFile && candidates.find(e => e.filePath === cfg.patchFile))
        || candidates[0]
        || (cfg.patchEntryId ? allEntries.find(e => e.id === cfg.patchEntryId) : undefined)
      if (found) {
        const nextConfig = mergeConfig(cfg.config, found.config)
        const nextId = found.id || cfg.patchEntryId || `mcp-${name}`
        const fileChanged = cfg.patchFile !== found.filePath
        if (JSON.stringify(nextConfig) !== JSON.stringify(cfg.config ?? null) || cfg.patchEntryId !== nextId || fileChanged) {
          changed = true
        }
        cfg.config = nextConfig
        cfg.patchEntryId = nextId
        cfg.patchFile = found.filePath
        const meta = readFigmaMetaFromText(readPatchTextAt(found.filePath))
        if (meta.expiresAt && meta.expiresAt !== cfg.figmaExpiresAt) { cfg.figmaExpiresAt = meta.expiresAt; changed = true }
        if (meta.refreshB64 && meta.refreshB64 !== cfg.figmaRefreshB64) { cfg.figmaRefreshB64 = meta.refreshB64; changed = true }
      } else if (!cfg.config) {
        if (recoverConfigForName(name)) changed = true
      }
    }
    return changed
  }

  /**
   * 把目标 server 的 insert 从包含它们的 patch 文件撤下（不含目标 insert 的文件绝不动）。
   * @returns {Map<string, string>} serverName -> 实际撤下它的 patch 文件路径。
   */
  const retractFromPatches = (serverNames, tokenHints) => {
    const retractedBy = new Map()
    const targetSet = new Set(serverNames)
    if (targetSet.size === 0) return retractedBy

    for (const filePath of patchPaths) {
      const text = readPatchTextAt(filePath)
      if (!text) continue
      const fileInsertEntries = collectPatchMcpEntries(text)
      const presentNames = new Set(fileInsertEntries.filter(e => targetSet.has(e.serverName)).map(e => e.serverName))
      if (presentNames.size === 0) continue // 该文件不含目标 insert，完全不读写

      let working = text
      if (presentNames.has('figma')) {
        const lines = working.split('\n')
        const bounds = findManagedBlockBounds(lines)
        if (bounds) {
          const blockText = lines.slice(bounds.openIdx + 1, bounds.closeIdx).join('\n')
          const meta = parseManagedBlockMeta(blockText)
          const cfg = state.servers.figma
          const expiresAt = meta.expiresAt || cfg?.figmaExpiresAt
          const refreshB64 = meta.refreshB64 || cfg?.figmaRefreshB64
          const token = meta.token || tokenHints?.figma || extractBearerToken(cfg?.config?.headers?.Authorization)
          const inner = []
          if (expiresAt) inner.push(`# figma-token-expires: ${expiresAt}`)
          if (refreshB64) inner.push(`# figma-refresh-b64: ${refreshB64}`)
          if (token) inner.push(`# Authorization: Bearer ${token}`)
          inner.push('- insert: []')
          working = [...lines.slice(0, bounds.openIdx + 1), ...inner, ...lines.slice(bounds.closeIdx)].join('\n')
        }
      }

      try {
        const doc = parseDocument(working, { logLevel: 'silent' })
        if (doc.contents && Array.isArray(doc.contents.items)) {
          for (let idx = 0; idx < doc.contents.items.length; idx += 1) {
            const seq = doc.getIn([idx, 'insert'])
            if (!seq || !Array.isArray(seq.items)) continue
            for (let i = seq.items.length - 1; i >= 0; i -= 1) {
              const node = seq.items[i]
              if (!node || typeof node.get !== 'function') continue
              const itemServer = node.getIn(['config', 'serverName'])
              const nodeName = node.get('name')
              if (presentNames.has(itemServer) && nodeName === MCP_PLUGIN_NAME) seq.items.splice(i, 1)
            }
            if (seq.items.length === 0) doc.setIn([idx, 'insert'], doc.createNode([]))
          }
          working = doc.toString()
        }
      } catch (error) {
        logWarn(`context-guard patch AST retract failed (${filePath}): ${messageOf(error)}`)
        continue
      }

      if (working !== text) writePatchTextAtomic(filePath, working)
      for (const name of presentNames) {
        if (!retractedBy.has(name)) retractedBy.set(name, filePath)
      }
    }
    return retractedBy
  }

  /**
   * 切回 keep 时把 config 写回全局 patch（优先写回 state 记录的 patchFile）。
   */
  const restoreToPatch = (serverName) => {
    const cfg = state.servers[serverName]
    const config = cfg?.config
    if (!config || typeof config !== 'object') return { changed: false }
    const id = cfg.patchEntryId || `mcp-${serverName}`

    // 选目标文件：cfg.patchFile > 含 figma 托管块文件 > patchPaths[0]
    let targetFile = typeof cfg.patchFile === 'string' && cfg.patchFile !== '' ? cfg.patchFile : ''
    if (!targetFile) {
      if (serverName === 'figma') {
        targetFile = patchPaths.find(p => findManagedBlockBounds(readPatchTextAt(p).split('\n')) !== null) || ''
      }
      if (!targetFile) targetFile = patchPaths[0] || ''
    }
    if (!targetFile) throw new Error(`没有可写回的 patch 文件（${serverName}）`)

    const text = readPatchTextAt(targetFile)
    if (serverName === 'figma') {
      const lines = text.split('\n')
      const bounds = findManagedBlockBounds(lines)
      if (bounds) {
        const blockText = lines.slice(bounds.openIdx + 1, bounds.closeIdx).join('\n')
        const meta = parseManagedBlockMeta(blockText)
        const expiresAt = meta.expiresAt || cfg.figmaExpiresAt || new Date(Date.now() + 3600_000).toISOString()
        const refreshB64 = meta.refreshB64 || cfg.figmaRefreshB64
        const nextConfig = clonePlain(config)
        nextConfig.serverName = 'figma'
        const rendered = YAML.stringify([{ insert: [{ id, name: MCP_PLUGIN_NAME, config: nextConfig }] }], { indent: 2 }).trimEnd().split('\n')
        const inner = [`# figma-token-expires: ${expiresAt}`]
        if (refreshB64) inner.push(`# figma-refresh-b64: ${refreshB64}`)
        inner.push(...rendered)
        const nextText = [...lines.slice(0, bounds.openIdx + 1), ...inner, ...lines.slice(bounds.closeIdx)].join('\n')
        if (nextText !== text) {
          try {
            writePatchTextAtomic(targetFile, nextText)
          } catch (error) {
            logWarn(`context-guard restore patch failed for ${serverName}: ${messageOf(error)}`)
            throw new Error(`写回 patch 失败（${serverName}）: ${messageOf(error)}`)
          }
          return { changed: true }
        }
        return { changed: false }
      }
    }

    try {
      const doc = parseDocument(text || '', { logLevel: 'silent' })
      if (!doc.contents || !Array.isArray(doc.contents.items)) {
        doc.contents = doc.createNode([])
      }
      let updated = false
      for (let idx = 0; idx < doc.contents.items.length && !updated; idx += 1) {
        const seq = doc.getIn([idx, 'insert'])
        if (!seq || !Array.isArray(seq.items)) continue
        for (const node of seq.items) {
          if (node && typeof node.getIn === 'function' && node.getIn(['config', 'serverName']) === serverName) {
            node.set('config', doc.createNode(config))
            updated = true
            break
          }
        }
      }
      if (!updated) {
        doc.contents.items.push(doc.createNode({ insert: [{ id, name: MCP_PLUGIN_NAME, config }] }))
      }
      const nextText = doc.toString()
      if (nextText !== text) {
        writePatchTextAtomic(targetFile, nextText)
        return { changed: true }
      }
      return { changed: false }
    } catch (error) {
      logWarn(`context-guard restore patch failed for ${serverName}: ${messageOf(error)}`)
      throw new Error(`写回 patch 失败（${serverName}）: ${messageOf(error)}`)
    }
  }

  // ---------- Loader 集成 ----------

  const listLoaderEntries = () => {
    const loader = getService('loader')
    if (!loader || typeof loader.entries !== 'function') return []
    try {
      return [...loader.entries()]
    } catch {
      return []
    }
  }

  const disableLoaderEntries = async (serverName, patchEntryId) => {
    const loader = getService('loader')
    if (!loader || typeof loader.entries !== 'function') return
    for (const entry of listLoaderEntries()) {
      try {
        if (entry?.options?.name !== MCP_PLUGIN_NAME || entry.disabled) continue
        const matchId = patchEntryId ? entry.options?.id === patchEntryId : false
        const matchServer = entry.options?.config?.serverName === serverName
        if ((matchId || matchServer) && typeof entry.update === 'function') {
          await entry.update({ disabled: true })
        }
      } catch (error) {
        logWarn(`context-guard disable loader entry failed for ${serverName}: ${messageOf(error)}`)
      }
    }
  }

  const matchingLoaderEntries = (serverName, patchEntryId) => {
    const out = []
    for (const entry of listLoaderEntries()) {
      if (entry?.options?.name !== MCP_PLUGIN_NAME) continue
      const matchId = patchEntryId ? entry.options?.id === patchEntryId : false
      const matchServer = entry.options?.config?.serverName === serverName
      if (matchId || matchServer) out.push(entry)
    }
    return out
  }

  /**
   * 恢复 patch 后重新启用当前进程里被 disable 的 loader entry。
   * @returns {Promise<boolean>} 无法热启用、需要重启时为 true
   */
  const enableLoaderEntries = async (serverName, patchEntryId) => {
    const loader = getService('loader')
    if (!loader || typeof loader.entries !== 'function') return false
    let restartRequired = false
    for (const entry of matchingLoaderEntries(serverName, patchEntryId)) {
      if (!entry.disabled) continue
      if (typeof entry.update !== 'function') {
        restartRequired = true
        continue
      }
      try {
        await entry.update({ disabled: false })
      } catch (error) {
        logWarn(`context-guard enable loader entry failed for ${serverName}: ${messageOf(error)}`)
        restartRequired = true
      }
    }
    return restartRequired
  }

  const normalizeMcpPluginModule = (ns) => {
    if (!ns) return null
    let p = ns.default ?? ns
    if (p && p.__esModule) p = p.default ?? p
    const Config = p?.Config ?? ns?.Config
    const inject = p?.inject ?? ns?.inject
    if (p && typeof p === 'object' && typeof p.apply === 'function') {
      if (!p.Config && Config) return { ...p, Config, inject: p.inject ?? inject }
      return p
    }
    if (typeof p === 'function') {
      return { apply: p, Config, inject, name: 'dsh-mcp-client' }
    }
    return null
  }

  const resolveMcpClientPlugin = async () => {
    if (cachedMcpClientPlugin) return cachedMcpClientPlugin
    const entries = listLoaderEntries()
    for (const entry of entries) {
      if (entry?.options?.name !== MCP_PLUGIN_NAME) continue
      const normalized = normalizeMcpPluginModule(entry.moduleNamespace)
      if (normalized) {
        cachedMcpClientPlugin = normalized
        return normalized
      }
    }
    for (const entry of entries) {
      try {
        const treeImport = entry?.parent?.tree?.import
        if (typeof treeImport !== 'function') continue
        const mod = await treeImport.call(entry.parent.tree, MCP_PLUGIN_NAME)
        const normalized = normalizeMcpPluginModule(mod)
        if (normalized) {
          cachedMcpClientPlugin = normalized
          return normalized
        }
      } catch {
        // 继续尝试其它 entry
      }
    }
    throw new Error('未找到 dsh-mcp-client 插件模块（loader 中无可用 @deepseek-ai/dsh-mcp-client moduleNamespace）')
  }

  const buildResolvedConfig = (serverName) => {
    const raw = state.servers[serverName]?.config
    let config = clonePlain(raw)
    config.startupTimeoutMs = config.startupTimeoutMs ?? 30000
    config.failOnStartupError = true
    config.reconnect = config.reconnect ?? {
      enabled: true,
      initialDelayMs: 500,
      maxDelayMs: 30000,
      maxAttempts: 10,
    }
    const host = getService('mcpClientHost')
    if (host && typeof host.validate === 'function') {
      try {
        const validated = host.validate(config, ['contextGuard', serverName])
        if (validated && typeof validated === 'object') return validated
      } catch (error) {
        logWarn(`context-guard mcpClientHost.validate failed (using raw config): ${messageOf(error)}`)
      }
    }
    return config
  }

  // ---------- 扫描与 effectiveMode / canManage ----------

  const ensureServerEntry = (serverName) => {
    let cfg = state.servers[serverName]
    if (!cfg) {
      cfg = {
        mode: state.defaultMode,
        modeExplicit: false,
        triggers: defaultTriggers(serverName),
        acknowledged: false,
        updatedAt: Date.now(),
      }
      state.servers[serverName] = cfg
    }
    return cfg
  }

  const hasStoredConfig = (serverName) => {
    const c = state.servers[serverName]?.config
    return Boolean(c && typeof c === 'object' && !Array.isArray(c))
  }

  /**
   * 为缺少 config 的 server 恢复配置：优先 loader entry 内存，其次受管块注释。
   * 只读受管块内的元数据，不会把其它 server 的 token/url 串过来。
   */
  const recoverConfigForName = (serverName) => {
    const cfg = state.servers[serverName] || ensureServerEntry(serverName)
    if (hasStoredConfig(serverName)) return false
    const fromLoader = findLoaderMcpEntryConfig(serverName)
    if (fromLoader && fromLoader.config && Object.keys(fromLoader.config).length > 1) {
      cfg.config = mergeConfig(cfg.config, fromLoader.config)
      cfg.patchEntryId = fromLoader.id || cfg.patchEntryId || `mcp-${serverName}`
      if (!cfg.patchFile && patchPaths.length > 0) cfg.patchFile = patchPaths[patchPaths.length - 1]
      return true
    }
    for (const filePath of patchPaths) {
      const text = readPatchTextAt(filePath)
      const recovered = recoverConfigFromPatchText(text, serverName)
      if (!recovered) continue
      cfg.config = recovered
      cfg.patchEntryId = cfg.patchEntryId || `mcp-${serverName}`
      cfg.patchFile = cfg.patchFile || filePath
      const meta = readFigmaMetaFromText(text)
      if (meta.expiresAt) cfg.figmaExpiresAt = meta.expiresAt
      if (meta.refreshB64) cfg.figmaRefreshB64 = meta.refreshB64
      return true
    }
    return false
  }

  const canManageWith = (serverName, insertServerNames) => insertServerNames.has(serverName) || hasStoredConfig(serverName)

  const effectiveModeOf = (serverName, canManage) => {
    if (!canManage) return 'keep'
    const cfg = state.servers[serverName]
    return cfg?.modeExplicit ? cfg.mode : state.defaultMode
  }

  const scanServers = () => {
    const map = new Map()
    const ensure = (name) => {
      let entry = map.get(name)
      if (!entry) {
        entry = { hasInsert: false, configFile: null, source: '已配置（暂未挂载工具）' }
        map.set(name, entry)
      }
      return entry
    }
    for (const filePath of patchPaths) {
      const text = readPatchTextAt(filePath)
      if (text === '') continue
      const shortPath = shortenPath(filePath)
      // 真实 insert 项：标记 hasInsert 与来源文件
      const insertNames = new Set()
      for (const entry of collectPatchMcpEntries(text)) {
        insertNames.add(entry.serverName)
      }
      for (const name of insertNames) {
        const entry = ensure(name)
        if (!entry.hasInsert) {
          entry.hasInsert = true
          entry.inPatch = true
          entry.configFile = filePath
          entry.source = `全局 patch: ${shortPath}`
        }
      }
      // 其它非 insert 但出现 serverName 的配置引用（过滤 # 注释行）：只用于发现名字，不标成可收编 insert
      for (const name of parsePatchServerNames(text)) {
        if (!insertNames.has(name) && !map.has(name)) {
          const entry = ensure(name)
          entry.configFile = filePath
          entry.source = `全局 patch 配置: ${shortPath}`
        }
      }
    }
    for (const tool of listGlobalTools()) {
      const name = tool && typeof tool.name === 'string' ? tool.name : ''
      const m = /^mcp__(.+?)__(.+)$/u.exec(name)
      if (!m) continue
      ensure(m[1])
    }
    for (const name of Object.keys(state.servers)) {
      const entry = ensure(name)
      const cfg = state.servers[name]
      if (!entry.hasInsert) {
        if (cfg.config) {
          entry.source = cfg.managedInPatch
            ? `按需托管（已收编自 ${shortenPath(cfg.patchFile || patchPaths[0] || '')}）`
            : '按需配置库'
          if (cfg.patchFile || patchPaths[0]) entry.configFile = cfg.patchFile || patchPaths[0]
        } else if (entry.source === '已配置（暂未挂载工具）') {
          entry.source = '运行时挂载（由运行时插件提供，无法由本插件独立卸载）'
        }
      }
    }
    // 无真实 insert 且无 stored config 的 server：统一给运行时说明（canManage 为 false）
    for (const [name, entry] of map) {
      if (!entry.hasInsert && !hasStoredConfig(name)) {
        entry.source = '运行时挂载（由运行时插件提供，无法由本插件独立卸载）'
      }
    }
    return map
  }

  const computeAutoManageableNames = (onlyServers) => {
    const allEntries = collectAllPatchMcpEntries()
    const insertServerNames = new Set(allEntries.map(e => e.serverName))
    const candidates = new Set([...Object.keys(state.servers), ...insertServerNames])
    // 先为 state 里已有但缺 config 的 server 尝试从注释块恢复 config，再判断 canManage（避免鸡生蛋漏判）
    const missingConfigNames = [...candidates].filter(name => !hasStoredConfig(name))
    if (missingConfigNames.length > 0) {
      let recoveredAny = false
      for (const name of missingConfigNames) {
        if (recoverConfigForName(name)) recoveredAny = true
      }
      if (recoveredAny) {
        try {
          persist()
        } catch (error) {
          logWarn(`context-guard persist after config recovery failed: ${messageOf(error)}`)
        }
      }
    }
    const out = []
    for (const name of candidates) {
      if (onlyServers && !onlyServers.includes(name)) continue
      const cm = canManageWith(name, insertServerNames)
      if (cm && effectiveModeOf(name, cm) === 'auto') out.push(name)
    }
    return out
  }

  const isSessionMounted = (sid, serverName) => {
    const rec = sessionMounts.get(sid)?.get(serverName)
    if (!rec || rec.status !== 'connected') return false
    if (rec.handle && rec.handle.fiber && (rec.handle.fiber.uid === null || rec.handle.fiber.uid === undefined)) return false
    return true
  }

  const countMountedSessions = (serverName) => {
    let count = 0
    for (const sid of sessionMounts.keys()) {
      if (isSessionMounted(sid, serverName)) count += 1
    }
    return count
  }

  /**
   * 生成契约规定的 contextGuardGet 快照 data（同步、只读汇总，不做异步 mount/dispose）。
   * @param {string} [sessionId] - 可选会话 id。
   */
  const getSnapshot = (sessionId) => {
    if (stateTaskDepth === 0) reloadStateIfExternallyModified()
    const sid = typeof sessionId === 'string' && sessionId !== '' ? sessionId : undefined
    const scan = scanServers()
    const insertServerNames = new Set(collectAllPatchMcpEntries().map(e => e.serverName))
    const names = [...scan.keys()].sort((a, b) => a.localeCompare(b))
    const globalTools = listGlobalTools()
    const agent = sid ? findAgentBySessionId(sid) : undefined
    const agentTools = agent ? listAgentTools(agent) : undefined

    const servers = names.map((serverName) => {
      const info = scan.get(serverName)
      const cfg = state.servers[serverName]
      const storedConfig = hasStoredConfig(serverName)
      const canManage = canManageWith(serverName, insertServerNames)
      const mode = effectiveModeOf(serverName, canManage)
      const prefix = `mcp__${serverName}__`
      const mounted = sid ? isSessionMounted(sid, serverName) : false
      const rec = sid ? sessionMounts.get(sid)?.get(serverName) : undefined

      // 如实反映真实可见工具：不借用其它对话的挂载工具数
      let toolsForCount
      if (sid && agentTools) toolsForCount = filterPrefixTools(agentTools, serverName)
      else toolsForCount = filterPrefixTools(globalTools, serverName)
      const toolCount = toolsForCount.length
      const estimatedTokens = estimateTokens(toolsForCount, serverName)
      if (cfg && toolCount > 0) cfg.lastKnownToolCount = toolCount
      const knownToolCount = cfg?.lastKnownToolCount > 0 ? cfg.lastKnownToolCount : toolCount

      // 真实可见性：本对话 agent 能看到前缀工具即为 true（含全局未收编完的情况）
      let activeForSession
      if (sid && agentTools) activeForSession = filterPrefixTools(agentTools, serverName).length > 0
      else activeForSession = filterPrefixTools(globalTools, serverName).length > 0 || (sid ? mounted : false)

      const sessionOverride = sid ? sessionOverrides.get(sid)?.has(serverName) === true : false
      let mountedStatus = 'unmounted'
      if (sid && rec) {
        if (rec.status === 'connected' && !mounted) mountedStatus = 'unmounted'
        else mountedStatus = rec.status
      }
      const managedInPatch = Boolean(
        !insertServerNames.has(serverName)
        && (cfg?.managedInPatch === true || (mode === 'auto' && storedConfig)),
      )
      return {
        serverName,
        displayName: displayNameOf(serverName),
        prefix,
        toolCount,
        knownToolCount,
        estimatedTokens,
        source: info.source,
        configFile: info.configFile,
        mode,
        triggers: cfg ? [...cfg.triggers] : defaultTriggers(serverName),
        acknowledged: cfg ? cfg.acknowledged === true : false,
        activeForSession,
        sessionOverride,
        maskedAgentCount: 0,
        mountedStatus,
        mountError: rec?.error ? String(rec.error) : null,
        mountedSessionsCount: countMountedSessions(serverName),
        managedInPatch,
        hasStoredConfig: storedConfig,
        canManage,
        restartRequired: cfg?.restartRequired === true,
      }
    })
    return {
      enabled: state.enabled,
      askOnSession: state.askOnSession,
      minTools: state.minTools,
      idleUnloadMinutes: state.idleUnloadMinutes,
      defaultMode: state.defaultMode,
      restartRequired: servers.some(s => s.restartRequired),
      servers,
    }
  }

  // ---------- 真按需挂载 / 卸载核心 ----------

  const deleteSessionOverride = (sid, serverName) => {
    const overrides = sessionOverrides.get(sid)
    if (!overrides) return
    overrides.delete(serverName)
    if (overrides.size === 0) sessionOverrides.delete(sid)
  }

  const withTimeout = (value, ms, message) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms)
    timer.unref?.()
    Promise.resolve(value).then(
      (result) => { clearTimeout(timer); resolve(result) },
      (error) => { clearTimeout(timer); reject(error) },
    )
  })

  const ensureMounted = async (sessionId, serverInput, opts = {}) => {
    const serverName = normalizeServerName(serverInput)
    const sid = sessionId === undefined || sessionId === null ? '' : String(sessionId)
    if (!sid) throw new Error('ensureMounted 需要 sessionId')
    if (serverName === '') throw new Error('ensureMounted 需要 server')

    let mapForSession = sessionMounts.get(sid)
    if (!mapForSession) {
      mapForSession = new Map()
      sessionMounts.set(sid, mapForSession)
    }
    const existing = mapForSession.get(serverName)
    if (existing) {
      if (existing.status === 'loading' && existing.promise) return existing.promise
      if (existing.status === 'connected' && existing.handle) {
        if (isSessionMounted(sid, serverName)) {
          existing.lastUsedAt = Date.now()
          return { ok: true, server: serverName, toolCount: existing.toolCount, loadedTools: existing.loadedTools ?? [] }
        }
        try { await existing.handle.dispose?.() } catch (error) { logWarn(`context-guard dispose stale handle failed for ${serverName}: ${messageOf(error)}`) }
        mapForSession.delete(serverName)
      } else if (existing.handle) {
        try { await existing.handle.dispose?.() } catch (error) { logWarn(`context-guard dispose stale handle failed for ${serverName}: ${messageOf(error)}`) }
        mapForSession.delete(serverName)
      }
    }

    if (!hasStoredConfig(serverName)) syncConfigFromPatchToState([serverName])
    const hasConfig = hasStoredConfig(serverName)
    const recordError = (msg) => {
      mapForSession.set(serverName, {
        status: 'error',
        error: msg,
        toolCount: 0,
        mountedAt: Date.now(),
        lastUsedAt: Date.now(),
      })
    }

    if (!hasConfig) {
      const msg = `server ${serverName} 没有可用于按需挂载的完整 config（可能由运行时插件提供或未在 patch 中配置）`
      recordError(msg)
      deleteSessionOverride(sid, serverName)
      throw new Error(msg)
    }
    if (disposed) {
      const msg = 'context-guard 已卸载'
      recordError(msg)
      deleteSessionOverride(sid, serverName)
      throw new Error(msg)
    }

    const agent = opts.agent && typeof opts.agent === 'object' ? opts.agent : findAgentBySessionId(sid)
    if (!agent || !agent.ctx || typeof agent.ctx.plugin !== 'function') {
      return { ok: false, pending: true, server: serverName, toolCount: 0, loadedTools: [], message: 'agent 尚未就绪，已登记待创建后自动挂载' }
    }
    if (sessionIdOfAgent(agent)) extraAgents.set(sessionIdOfAgent(agent), agent)

    let overrides = sessionOverrides.get(sid)
    if (!overrides) {
      overrides = new Set()
      sessionOverrides.set(sid, overrides)
    }
    overrides.add(serverName)

    const rec = {
      handle: undefined,
      status: 'loading',
      toolCount: 0,
      mountedAt: Date.now(),
      lastUsedAt: Date.now(),
      loadedTools: [],
      promise: undefined,
    }
    mapForSession.set(serverName, rec)

    const promise = (async () => {
      try {
        const resolvedConfig = buildResolvedConfig(serverName)
        const McpClientPlugin = await resolveMcpClientPlugin()
        if (disposed || rec.handle) return { ok: false, server: serverName, toolCount: 0, loadedTools: [] }
        const handle = agent.ctx.plugin(McpClientPlugin, resolvedConfig)
        rec.handle = handle
        const timeoutMs = Number.isFinite(resolvedConfig.startupTimeoutMs) && resolvedConfig.startupTimeoutMs > 0
          ? resolvedConfig.startupTimeoutMs
          : 30000
        await withTimeout(handle, timeoutMs, `挂载 ${serverName} 超时（${timeoutMs}ms）`)
        if (handle?.fiber && (handle.fiber.uid === null || handle.fiber.uid === undefined)) {
          throw new Error('挂载后 fiber 已失效（uid 为空）')
        }
        rec.status = 'connected'
        rec.lastUsedAt = Date.now()
        const names = [...new Set(listAgentTools(agent)
          .map(t => (t && typeof t.name === 'string' ? t.name : ''))
          .filter(n => n.startsWith(`mcp__${serverName}__`)))]
        rec.toolCount = names.length
        rec.loadedTools = names
        estimateTokens(listAgentTools(agent).filter(t => names.includes(t?.name)), serverName)
        if (names.length > 0 && state.servers[serverName]) {
          state.servers[serverName].lastKnownToolCount = names.length
          try {
            persist()
          } catch (error) {
            logWarn(`context-guard persist tool count failed: ${messageOf(error)}`)
          }
        }
        return { ok: true, server: serverName, toolCount: names.length, loadedTools: names.slice(0, 30) }
      } catch (error) {
        const msg = messageOf(error)
        rec.status = 'error'
        rec.error = msg
        deleteSessionOverride(sid, serverName)
        if (rec.handle) {
          try { await rec.handle.dispose?.() } catch (error) { logWarn(`context-guard dispose failed handle failed for ${serverName}: ${messageOf(error)}`) }
        }
        throw error instanceof Error ? error : new Error(msg)
      } finally {
        rec.promise = undefined
      }
    })()
    promise.catch(() => {})
    rec.promise = promise
    return promise
  }

  const unmountSessionServer = (sessionId, serverInput) => {
    const serverName = normalizeServerName(serverInput)
    const sid = sessionId === undefined || sessionId === null ? '' : String(sessionId)
    const overrides = sessionOverrides.get(sid)
    if (overrides) {
      overrides.delete(serverName)
      if (overrides.size === 0) sessionOverrides.delete(sid)
    }
    const mapForSession = sessionMounts.get(sid)
    const rec = mapForSession?.get(serverName)
    if (mapForSession && rec) {
      mapForSession.delete(serverName)
      if (mapForSession.size === 0) sessionMounts.delete(sid)
    }
    if (!rec?.handle) return Promise.resolve()
    try {
      return Promise.resolve(rec.handle.dispose?.()).catch((error) => {
        logWarn(`context-guard dispose handle failed for ${serverName}: ${messageOf(error)}`)
      })
    } catch (error) {
      logWarn(`context-guard dispose handle failed for ${serverName}: ${messageOf(error)}`)
      return Promise.resolve()
    }
  }

  const unmountAllForServer = async (serverName) => {
    const tasks = []
    for (const sid of Array.from(sessionMounts.keys())) {
      if (sessionMounts.get(sid)?.has(serverName)) tasks.push(unmountSessionServer(sid, serverName))
    }
    for (const [sid, set] of Array.from(sessionOverrides.entries())) {
      set.delete(serverName)
      if (set.size === 0) sessionOverrides.delete(sid)
    }
    await Promise.allSettled(tasks)
  }

  const runIdleCheck = (now = Date.now()) => {
    const minutes = state.idleUnloadMinutes
    if (!Number.isFinite(minutes) || minutes <= 0) return Promise.resolve()
    const limitMs = minutes * 60000
    const tasks = []
    for (const [sid, map] of Array.from(sessionMounts.entries())) {
      for (const [name, rec] of Array.from(map.entries())) {
        if (rec.status === 'connected' && Number.isFinite(rec.lastUsedAt) && now - rec.lastUsedAt > limitMs) {
          tasks.push(unmountSessionServer(sid, name))
        }
      }
    }
    return Promise.allSettled(tasks)
  }

  // ---------- 收编（全局撤下 + loader 卸载 + 回写再收编） ----------

  const recordGlobalToolCount = (serverName) => {
    const count = filterPrefixTools(listGlobalTools(), serverName).length
    if (count > 0 && state.servers[serverName]) state.servers[serverName].lastKnownToolCount = count
  }

  const runReconcileAuto = async (onlyServers) => {
    if (disposed) return
    const targets = computeAutoManageableNames(onlyServers)
    if (targets.length === 0) return
    for (const name of targets) ensureServerEntry(name)
    // 1) 捕获/恢复 config 到 state 并先落盘，保证 config 永不丢
    syncConfigFromPatchToState(targets)
    for (const name of targets) recordGlobalToolCount(name)
    try { persist() } catch (error) { logWarn(`context-guard persist failed: ${messageOf(error)}`) }

    // 2) 撤下各 patch 文件中属于目标 server 的 insert（不动其它文件与非目标 insert）
    const tokenHints = targets.includes('figma')
      ? { figma: extractBearerToken(state.servers.figma?.config?.headers?.Authorization) }
      : {}
    const retractedBy = retractFromPatches(targets, tokenHints)
    const remainingInserts = new Set(collectAllPatchMcpEntries().map(e => e.serverName))
    for (const name of targets) {
      const cfg = state.servers[name]
      if (retractedBy.get(name)) cfg.patchFile = retractedBy.get(name)
      cfg.managedInPatch = Boolean(cfg.config) && !remainingInserts.has(name)
    }
    try { persist() } catch (error) { logWarn(`context-guard persist failed: ${messageOf(error)}`) }

    // 3) 禁用运行中的全局 loader entry
    for (const name of targets) {
      const cfg = state.servers[name]
      if (!cfg.config && !cfg.patchEntryId) continue
      await disableLoaderEntries(name, cfg.patchEntryId)
    }
  }

  const reconcileFromPatch = (onlyServers) => {
    const run = () => runReconcileAuto(onlyServers).catch((error) => {
      logWarn(`context-guard reconcile failed: ${messageOf(error)}`)
    })
    return enqueueStateTask(run)
  }

  // ---------- 消息事件与 loader 工具 ----------

  const handleSessionEvent = (session, event) => {
    if (disposed) return
    if (stateTaskDepth === 0) reloadStateIfExternallyModified()
    if (event?.type === 'tool/result') {
      const rawId = session?.id ?? session?.sessionId
      if (rawId !== undefined && rawId !== null) {
        const sid = String(rawId)
        const map = sessionMounts.get(sid)
        if (map && map.size > 0) {
          let toolName = event?.data?.toolName ?? event?.data?.name ?? event?.data?.message?.toolName ?? event?.data?.message?.name
          if (typeof toolName !== 'string' && Array.isArray(event?.data?.message?.content)) {
            const tc = event.data.message.content.find(b => typeof b?.toolName === 'string')
            if (tc) toolName = tc.toolName
          }
          if (typeof toolName === 'string') {
            for (const name of map.keys()) {
              if (toolName.startsWith(`mcp__${name}__`)) map.get(name).lastUsedAt = Date.now()
            }
          }
        }
      }
      return
    }
    if (!state.enabled || event?.type !== 'user/message') return
    if (event.surfaceOp !== 'append') return
    if (event.data?.source?.kind !== 'user') return
    let text = extractUserMessageText(event?.data)
    if (text === '') {
      if (typeof event?.data?.text === 'string') text = event.data.text
      else if (typeof event?.data?.content === 'string') text = event.data.content
    }
    if (text === '') return
    const rawId = session?.id ?? session?.sessionId
    if (rawId === undefined || rawId === null || String(rawId) === '') return
    const sessionId = String(rawId)
    const lower = text.toLowerCase()
    const insertServerNames = new Set(collectAllPatchMcpEntries().map(e => e.serverName))
    const matched = []
    for (const [name, cfg] of Object.entries(state.servers)) {
      const cm = hasStoredConfig(name) || insertServerNames.has(name)
      const mode = effectiveModeOf(name, cm)
      if (mode !== 'auto') continue
      const kws = Array.isArray(cfg.triggers) ? cfg.triggers : []
      if (kws.some(kw => triggerMatches(lower, kw))) {
        matched.push(name)
      }
    }
    if (matched.length === 0) return
    for (const name of matched) {
      let overrides = sessionOverrides.get(sessionId)
      if (!overrides) {
        overrides = new Set()
        sessionOverrides.set(sessionId, overrides)
      }
      overrides.add(name)
      void ensureMounted(sessionId, name).catch((error) => {
        logWarn(`context-guard auto mount failed for ${name} in ${sessionId}: ${messageOf(error)}`)
      })
    }
  }

  const loadServerTools = async (serverInput, agentInput) => {
    const serverName = normalizeServerName(serverInput)
    if (serverName === '') {
      return { ok: false, server: String(serverInput ?? ''), toolCount: 0, loadedTools: [], message: '缺少 server 参数（例如 figma）' }
    }
    const agent = agentInput && typeof agentInput === 'object' ? agentInput : undefined
    const sid = agent ? sessionIdOfAgent(agent) : ''
    if (!sid) {
      return { ok: false, server: serverName, toolCount: 0, loadedTools: [], message: '无法确定当前会话 sessionId（缺少 agent）' }
    }
    try {
      const result = await ensureMounted(sid, serverName, { agent })
      if (result.pending) {
        return { ok: false, server: serverName, toolCount: 0, loadedTools: [], message: result.message }
      }
      const names = Array.isArray(result.loadedTools) && result.loadedTools.length > 0
        ? result.loadedTools
        : listAgentTools(agent).map(t => t?.name ?? '').filter(n => n.startsWith(`mcp__${serverName}__`))
      const toolCount = sessionMounts.get(sid)?.get(serverName)?.toolCount ?? names.length
      const message = names.length > 0
        ? `已为本对话按需挂载 ${serverName} MCP（共 ${toolCount} 个工具），下一轮即可直接调用：${names.slice(0, 8).join(', ')}${names.length > 8 ? ' 等' : ''}`
        : `已为本对话挂载 ${serverName} MCP，但当前尚未发现该服务的工具（连接可能仍在建立中）。`
      return { ok: true, server: serverName, toolCount, loadedTools: names.slice(0, 30), message }
    } catch (error) {
      return {
        ok: false,
        server: serverName,
        toolCount: 0,
        loadedTools: [],
        message: `挂载失败: ${messageOf(error)}`,
      }
    }
  }

  // ---------- Actions ----------

  const applySetMode = async (serverName, mode, sid) => {
    if (!VALID_MODES.has(mode)) throw new Error(`非法 mode：${String(mode)}`)
    const cfg = ensureServerEntry(serverName)
    const beforeCfg = clonePlain(cfg)
    const rollback = () => {
      state.servers[serverName] = beforeCfg
      try {
        persist()
      } catch (error) {
        logWarn(`context-guard rollback persist failed for ${serverName}: ${messageOf(error)}`)
      }
    }

    if (mode === 'auto') {
      try {
        syncConfigFromPatchToState([serverName])
        recordGlobalToolCount(serverName)
        const tokenHints = serverName === 'figma'
          ? { figma: extractBearerToken(state.servers[serverName]?.config?.headers?.Authorization) }
          : {}
        const retractedBy = retractFromPatches([serverName], tokenHints)
        const liveCfg = state.servers[serverName] || cfg
        if (retractedBy.get(serverName)) liveCfg.patchFile = retractedBy.get(serverName)
        const stillHasInsert = collectAllPatchMcpEntries().some(e => e.serverName === serverName)
        liveCfg.managedInPatch = hasStoredConfig(serverName) && !stillHasInsert
        liveCfg.mode = 'auto'
        liveCfg.modeExplicit = true
        liveCfg.acknowledged = true
        liveCfg.updatedAt = Date.now()
        liveCfg.restartRequired = false
        await unmountAllForServer(serverName)
        persist()
        if (hasStoredConfig(serverName)) await disableLoaderEntries(serverName, liveCfg.patchEntryId)
      } catch (error) {
        rollback()
        throw error instanceof Error ? error : new Error(messageOf(error))
      }
    } else {
      // keep / ask：先把 config 写回全局 patch（写失败直接抛错，不改 state）
      try {
        restoreToPatch(serverName)
        await unmountAllForServer(serverName)
        const restartRequired = await enableLoaderEntries(serverName, cfg.patchEntryId)
        cfg.mode = mode
        cfg.modeExplicit = true
        cfg.acknowledged = mode !== 'ask'
        cfg.updatedAt = Date.now()
        cfg.managedInPatch = false
        cfg.restartRequired = restartRequired
        persist()
      } catch (error) {
        rollback()
        throw error instanceof Error ? error : new Error(messageOf(error))
      }
    }
    return getSnapshot(sid)
  }

  const applyDefaultModeChange = async (nextDefaultMode) => {
    if (!VALID_MODES.has(nextDefaultMode)) throw new Error('defaultMode 必须是 auto、keep 或 ask 之一')
    const prevDefaultMode = state.defaultMode
    // 先算变更前各非显式 server 的 effectiveMode
    const candidateNames = new Set([...scanServers().keys(), ...Object.keys(state.servers)])
    const beforeInsertNames = new Set(collectAllPatchMcpEntries().map(e => e.serverName))
    const prevModes = new Map()
    for (const name of candidateNames) {
      const cm = hasStoredConfig(name) || beforeInsertNames.has(name)
      prevModes.set(name, effectiveModeOf(name, cm))
    }

    state.defaultMode = nextDefaultMode
    persist()

    const afterInsertNames = new Set(collectAllPatchMcpEntries().map(e => e.serverName))
    const toAuto = []
    const toKeep = []
    const toAsk = []
    for (const name of candidateNames) {
      const cfg = state.servers[name]
      if (cfg?.modeExplicit === true) continue // 用户单独点过模式的 server 不覆盖
      const cm = canManageWith(name, afterInsertNames)
      const nextMode = effectiveModeOf(name, cm)
      if (nextMode === prevModes.get(name)) continue
      if (nextMode === 'auto' && cm) toAuto.push(name)
      else if (nextMode === 'keep' && cfg && (cfg.managedInPatch || hasStoredConfig(name))) toKeep.push(name)
      else if (nextMode === 'ask') toAsk.push(name)
    }

    const restoreNames = [...toKeep, ...toAsk]
    const beforeServers = new Map(restoreNames.map(name => [name, clonePlain(state.servers[name])]))
    const processed = []
    try {
      for (const name of restoreNames) {
        restoreToPatch(name)
        await unmountAllForServer(name)
        const cfg = state.servers[name]
        if (!cfg) continue
        cfg.managedInPatch = false
        cfg.restartRequired = await enableLoaderEntries(name, cfg.patchEntryId)
        processed.push(name)
      }
      if (toKeep.length > 0 || toAsk.length > 0) persist()
    } catch (error) {
      for (const name of processed.reverse()) {
        try {
          retractFromPatches([name], {})
          await disableLoaderEntries(name, beforeServers.get(name)?.patchEntryId)
          const snapshot = beforeServers.get(name)
          if (snapshot === undefined) delete state.servers[name]
          else state.servers[name] = snapshot
        } catch (rollbackError) {
          logWarn(`context-guard rollback server ${name} failed: ${messageOf(rollbackError)}`)
        }
      }
      state.defaultMode = prevDefaultMode
      try { persist() } catch (e) { logWarn(`context-guard rollback defaultMode persist failed: ${messageOf(e)}`) }
      throw error
    }
    if (toAuto.length > 0) {
      await reconcileFromPatch(toAuto)
    }
  }

  const applyActionInner = async (op) => {
    if (!op || typeof op !== 'object' || typeof op.action !== 'string') {
      throw new Error('contextGuardAction 需要 action 字段')
    }
    const sid = typeof op.sessionId === 'string' ? op.sessionId : undefined
    switch (op.action) {
      case 'setSettings': {
        if (op.defaultMode !== undefined && !VALID_MODES.has(op.defaultMode)) {
          throw new Error(`非法 defaultMode：${String(op.defaultMode)}`)
        }
        const updates = {}
        if (op.enabled !== undefined) {
          if (typeof op.enabled !== 'boolean') throw new Error('enabled 必须是布尔值')
          updates.enabled = op.enabled
        }
        if (op.askOnSession !== undefined) {
          if (typeof op.askOnSession !== 'boolean') throw new Error('askOnSession 必须是布尔值')
          updates.askOnSession = op.askOnSession
        }
        if (op.minTools !== undefined) {
          const n = Number(op.minTools)
          if (!Number.isFinite(n) || n < 0) throw new Error('minTools 必须是非负数字')
          updates.minTools = Math.floor(n)
        }
        if (op.idleUnloadMinutes !== undefined) {
          const n = Number(op.idleUnloadMinutes)
          if (!Number.isFinite(n) || n < 0) throw new Error('idleUnloadMinutes 必须是非负整数')
          updates.idleUnloadMinutes = Math.floor(n)
        }
        const prev = {}
        for (const key of Object.keys(updates)) prev[key] = state[key]
        Object.assign(state, updates)
        try {
          persist()
        } catch (error) {
          Object.assign(state, prev)
          throw error
        }
        if (op.defaultMode !== undefined && op.defaultMode !== state.defaultMode) {
          try {
            await applyDefaultModeChange(op.defaultMode)
          } catch (error) {
            Object.assign(state, prev)
            try { persist() } catch (e) { logWarn(`context-guard rollback settings persist failed: ${messageOf(e)}`) }
            throw error
          }
        }
        return getSnapshot(sid)
      }
      case 'setMode': {
        const serverName = normalizeServerName(op.server)
        if (!serverName) throw new Error('setMode 需要 server')
        return applySetMode(serverName, op.mode, sid)
      }
      case 'acknowledge': {
        const serverName = normalizeServerName(op.server)
        if (!serverName) throw new Error('acknowledge 需要 server')
        const cfg = ensureServerEntry(serverName)
        cfg.acknowledged = true
        cfg.updatedAt = Date.now()
        persist()
        return getSnapshot(sid)
      }
      case 'setTriggers': {
        const serverName = normalizeServerName(op.server)
        if (!serverName) throw new Error('setTriggers 需要 server')
        if (!Array.isArray(op.triggers)) throw new Error('setTriggers 需要 triggers 数组')
        const cfg = ensureServerEntry(serverName)
        cfg.triggers = normalizeTriggers(op.triggers)
        cfg.updatedAt = Date.now()
        persist()
        return getSnapshot(sid)
      }
      case 'enableForSession': {
        const serverName = normalizeServerName(op.server)
        if (!serverName) throw new Error('enableForSession 需要 server')
        if (typeof op.sessionId !== 'string' || op.sessionId.trim() === '') throw new Error('enableForSession 需要 sessionId')
        if (typeof op.enabled !== 'boolean') throw new Error('enableForSession 需要布尔 enabled')
        const targetSid = op.sessionId
        if (op.enabled) {
          let overrides = sessionOverrides.get(targetSid)
          if (!overrides) {
            overrides = new Set()
            sessionOverrides.set(targetSid, overrides)
          }
          overrides.add(serverName)
          try {
            await ensureMounted(targetSid, serverName)
          } catch (error) {
            logWarn(`context-guard enableForSession mount failed: ${messageOf(error)}`)
          }
        } else {
          await unmountSessionServer(targetSid, serverName)
        }
        return getSnapshot(targetSid)
      }
      default:
        throw new Error(`未知 contextGuardAction：${op.action}`)
    }
  }

  const applyAction = (op) => enqueueStateTask(() => applyActionInner(op))

  // ---------- 生命周期清理 ----------

  const dispose = () => {
    if (disposed) return disposePromise ?? Promise.resolve()
    disposed = true
    if (idleTimer) {
      clearInterval(idleTimer)
      idleTimer = null
    }
    if (watchDebounceTimer) {
      clearTimeout(watchDebounceTimer)
      watchDebounceTimer = null
    }
    while (patchWatchers.length > 0) {
      const w = patchWatchers.pop()
      try { w.close() } catch { /* ignore */ }
    }
    while (cleanups.length > 0) {
      const fn = cleanups.pop()
      try { fn() } catch { /* ignore */ }
    }
    const disposeTasks = []
    for (const map of sessionMounts.values()) {
      for (const rec of map.values()) {
        if (rec.handle) {
          try {
            disposeTasks.push(Promise.resolve(rec.handle.dispose()).catch(() => {}))
          } catch { /* ignore */ }
        }
      }
    }
    sessionMounts.clear()
    sessionOverrides.clear()
    extraAgents.clear()
    disposePromise = Promise.allSettled(disposeTasks).then(() => undefined)
    return disposePromise
  }

  const pushCleanup = (maybeDisposer) => {
    if (typeof maybeDisposer === 'function') cleanups.push(maybeDisposer)
  }

  // 启动初始化：先确保默认项落盘，再对所有 effectiveMode === 'auto' 且可管理的 server 自动收编
  // （含干净首启新默认出来的 auto server，以及 defaultMode: 'auto' 下 profile patch 中的 server）。
  let ready = Promise.resolve()
  try {
    const autoTargets = computeAutoManageableNames()
    if (autoTargets.length > 0) {
      for (const name of autoTargets) ensureServerEntry(name)
      syncConfigFromPatchToState(autoTargets)
      for (const name of autoTargets) recordGlobalToolCount(name)
      persist()
      ready = reconcileFromPatch(autoTargets)
    }
  } catch (error) {
    logWarn(`context-guard initial reconcile failed: ${messageOf(error)}`)
  }

  if (typeof ctx.on === 'function') {
    pushCleanup(ctx.on('agent/created', (payload) => {
      if (disposed) return
      const agent = payload && payload.ctx ? payload : (payload?.agent ?? payload)
      if (!agent || typeof agent !== 'object') return
      const sid = sessionIdOfAgent(agent)
      if (!sid) return
      extraAgents.set(sid, agent)
      if (!state.enabled) return
      const overrides = sessionOverrides.get(sid)
      if (!overrides || overrides.size === 0) return
      for (const name of overrides) {
        void ensureMounted(sid, name, { agent }).catch((error) => {
          logWarn(`context-guard agent/created auto mount failed: ${messageOf(error)}`)
        })
      }
    }))
    pushCleanup(ctx.on('agent/disposed', (payload) => {
      const agent = payload?.agent ?? payload
      const sid = agent && typeof agent === 'object' ? sessionIdOfAgent(agent) : (typeof payload === 'string' ? payload : '')
      for (const [key, ref] of extraAgents) {
        if (ref === agent || (sid && key === sid)) extraAgents.delete(key)
      }
      if (sid) {
        const map = sessionMounts.get(sid)
        if (map) {
          for (const rec of map.values()) {
            if (rec.handle) {
              try { void Promise.resolve(rec.handle.dispose()).catch(() => {}) } catch { /* ignore */ }
            }
          }
        }
        sessionMounts.delete(sid)
        sessionOverrides.delete(sid)
      }
    }))
    pushCleanup(ctx.on('session/event', (sessionOrEvent, maybeEvent) => {
      try {
        if (maybeEvent !== undefined) handleSessionEvent(sessionOrEvent, maybeEvent)
        else handleSessionEvent(sessionOrEvent?.session, sessionOrEvent)
      } catch (error) {
        logWarn(`context-guard session/event failed: ${messageOf(error)}`)
      }
    }))
  }

  // 各 patch 文件目录 watcher（home 与 profile 目录不同则分别监听；500ms 防抖；unref；dispose 全关）
  if (watch !== false && patchPaths.length > 0 && typeof fs.watch === 'function') {
    for (const filePath of patchPaths) {
      if (!ownPatchWrites.has(filePath)) ownPatchWrites.set(filePath, readPatchTextAt(filePath))
    }
    const dirToBaseNames = new Map()
    for (const filePath of patchPaths) {
      const dir = path.dirname(filePath)
      let set = dirToBaseNames.get(dir)
      if (!set) {
        set = new Set()
        dirToBaseNames.set(dir, set)
      }
      set.add(path.basename(filePath))
    }
    for (const [dir, baseNames] of dirToBaseNames) {
      try {
        const watcher = fs.watch(dir, { persistent: false }, (_eventType, filename) => {
          if (disposed || writingPatch) return
          if (filename && !baseNames.has(path.basename(String(filename)))) return
          if (watchDebounceTimer) clearTimeout(watchDebounceTimer)
          watchDebounceTimer = setTimeout(() => {
            watchDebounceTimer = null
            if (disposed || writingPatch) return
            const externalChanged = patchPaths.some((filePath) => ownPatchWrites.get(filePath) !== readPatchTextAt(filePath))
            if (!externalChanged) return
            void reconcileFromPatch()
          }, 500)
          watchDebounceTimer.unref?.()
        })
        watcher.unref?.()
        patchWatchers.push(watcher)
      } catch (error) {
        logWarn(`context-guard fs.watch failed (${dir}): ${messageOf(error)}`)
      }
    }
  }

  idleTimer = setInterval(() => {
    void runIdleCheck()
  }, 60000)
  idleTimer.unref?.()

  if (typeof ctx.inject === 'function') {
    ctx.inject(['tools'], (scope) => {
      try {
        const loadableNames = new Set()
        for (const [name] of Object.entries(state.servers)) {
          if (hasStoredConfig(name)) loadableNames.add(name)
        }
        for (const entry of collectAllPatchMcpEntries()) loadableNames.add(entry.serverName)
        const namesSuffix = loadableNames.size > 0 ? `当前可加载的服务：${[...loadableNames].sort().join(', ')}` : ''
        scope.tools.register(defineTool({
          name: LOAD_MCP_TOOL_NAME,
          host: 'independent',
          description: `按需加载 MCP 服务工具。当任务需要用到某个 MCP 服务（如 Figma 设计稿、网页搜索、本地媒体、其他外部工具）但当前工具列表里没有 mcp__<服务名>__* 工具时，调用本工具按 serverName 加载该服务的工具，加载完成后下一轮即可调用。${namesSuffix}`,
          parameters: {
            server: { type: 'string', required: true, description: 'MCP 服务名称（serverName），例如 figma、concat、magpie_web_search' },
          },
          output: {
            schema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                ok: { type: 'boolean', required: true },
                server: { type: 'string', required: true },
                toolCount: { type: 'number', required: true },
                loadedTools: { type: 'array', items: { type: 'string' }, required: true },
                message: { type: 'string', required: true },
              },
            },
            render: (_args, value) => [{ type: 'text', text: value.message }],
          },
          presentCall: (args) => ({
            card: 'generic',
            kind: 'other',
            title: `加载 ${String(args?.server ?? '')} MCP 工具`,
            rawInput: String(args?.server ?? ''),
            content: [],
          }),
          async execute(args, exec) {
            return loadServerTools(args?.server, exec?.agent ?? args?.agent)
          },
        }))
      } catch (error) {
        logWarn(`kt_load_mcp_tools registration failed: ${messageOf(error)}`)
      }
    })
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => dispose(), 'kt-rewind.context-guard.dispose')
  }

  return {
    getSnapshot,
    applyAction,
    handleSessionEvent,
    loadServerTools,
    ensureMounted,
    unmountSessionServer,
    reconcileFromPatch,
    _runIdleCheck: runIdleCheck,
    sessionMounts,
    sessionOverrides,
    ready,
    dispose,
    storePath,
    patchPaths: [...patchPaths],
  }
}
