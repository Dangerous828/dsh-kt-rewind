// test/context-guard.test.mjs — Context Guard「真按需挂载 / 卸载」宿主单测。
// 全部使用 mkdtemp 临时 patch 文件 + patchFilePath / patchFilePaths 注入（默认 watch:false），绝不写真实 ~/.dsh。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import YAML, { parseDocument } from 'yaml'
import { createContextGuard, parsePatchServerNames, resolveProfileName, LOAD_MCP_TOOL_NAME } from '../lib/context-guard.mjs'
import { mountPlugin } from './helpers/ctx-harness.mjs'
import { readFigmaStatus, writeFigmaPatch } from '/Users/cpuser/.dsh/profiles/desktop/node_modules/dsh-figma-mcp/lib/patch.js'

const FIGMA_MARK_START = '# --- figma-mcp managed (auto-generated; do not edit) ---'
const FIGMA_MARK_END = '# --- end figma-mcp managed ---'
const INITIAL_TOKEN = 'figu_test_initial_token_123'
const INITIAL_EXPIRES = '2027-03-16T16:47:39.913Z'
const INITIAL_REFRESH_BUNDLE = {
  client_id: 'test-client-id',
  client_secret: 'test-client-secret',
  refresh_token: 'figu_refresh_token_test',
}
const INITIAL_REFRESH_B64 = Buffer.from(JSON.stringify(INITIAL_REFRESH_BUNDLE), 'utf8').toString('base64')

const makeFigmaConfig = (token = INITIAL_TOKEN) => ({
  serverName: 'figma',
  transport: 'streamable-http',
  url: 'https://mcp.figma.com/mcp',
  headers: { Authorization: `Bearer ${token}` },
  toolCallTimeoutMs: 60000,
  reconnect: { enabled: true, initialDelayMs: 500, maxDelayMs: 30000, maxAttempts: 10 },
})

const renderStandardFigmaPatch = (token = INITIAL_TOKEN, expiresAt = INITIAL_EXPIRES, refreshB64 = INITIAL_REFRESH_B64) => [
  '# dsh home patch layer',
  '',
  FIGMA_MARK_START,
  `# figma-token-expires: ${expiresAt}`,
  `# figma-refresh-b64: ${refreshB64}`,
  '- insert:',
  '    - id: mcp-figma',
  "      name: '@deepseek-ai/dsh-mcp-client'",
  '      config:',
  '        serverName: figma',
  '        transport: streamable-http',
  '        url: https://mcp.figma.com/mcp',
  '        headers:',
  `          Authorization: Bearer ${token}`,
  '        toolCallTimeoutMs: 60000',
  '        reconnect:',
  '          enabled: true',
  '          initialDelayMs: 500',
  '          maxDelayMs: 30000',
  '          maxAttempts: 10',
  FIGMA_MARK_END,
  '',
  '# keep this top-level comment',
  '- insert:',
  "    - id: some-unrelated-plugin",
  "      name: 'dsh-some-other-plugin'",
  '',
].join('\n')

const renderProfilePatch = () => [
  '# profile desktop patch with comments',
  '- insert:',
  '    - id: mcp-concat',
  "      name: '@deepseek-ai/dsh-mcp-client'",
  '      config:',
  '        serverName: concat',
  '        command: node',
  '        args:',
  '          - /opt/concat/server.js',
  '          - --stdio',
  '        env:',
  '          CONCAT_API_KEY: secret-key-123',
  '        inputTypes: [text, image]',
  "        disabled: !!js process.platform === 'win32'",
  '    - id: mcp-magpie-h3',
  "      name: '@deepseek-ai/dsh-mcp-client'",
  '      config:',
  '        serverName: magpie_h3',
  '        transport: streamable-http',
  '        url: http://127.0.0.1:3425/mcp/h3',
  '    - id: mcp-minimax-design',
  "      name: '@deepseek-ai/dsh-mcp-client'",
  '      config:',
  '        serverName: minimax-design',
  '        transport: streamable-http',
  '        url: http://127.0.0.1:3425/mcp/design',
  '- id: some-override-plugin',
  '  disabled: false',
  '# trailing profile comment',
  '',
].join('\n')

function makeMcpTools(server, count, tag = '') {
  return Array.from({ length: count }, (_, i) => ({
    name: `mcp__${server}__tool_${tag}${i}`,
    description: `Tool ${i} schema for ${server} ` + 'x'.repeat(1200),
    parameters: { type: 'object', properties: {} },
  }))
}

/**
 * 组装 fake ctx + fake agents（真实按 scope 隔离工具）+ fake loader entries + fake agent.ctx.plugin。
 */
async function makeEnv(t, opts = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-context-guard-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const dataDir = path.join(root, 'data')
  const patchFilePath = path.join(root, 'cordis.patch.yml')
  const homeText = opts.patchText === undefined ? renderStandardFigmaPatch() : opts.patchText
  if (homeText !== null) {
    await fs.writeFile(patchFilePath, homeText, 'utf8')
  }

  let profilePatchPath = null
  if (opts.profilePatchText !== undefined && opts.profilePatchText !== null) {
    const profileDir = path.join(root, 'profiles', opts.profileName ?? 'desktop')
    await fs.mkdir(profileDir, { recursive: true })
    profilePatchPath = path.join(profileDir, 'cordis.patch.yml')
    await fs.writeFile(profilePatchPath, opts.profilePatchText, 'utf8')
  }
  const effectivePatchPaths = opts.patchFilePaths
    ?? (profilePatchPath ? [patchFilePath, profilePatchPath] : (homeText !== null ? [patchFilePath] : []))

  const handlers = new Map()
  const effectCleanups = []
  const restrictCalls = []
  const registeredTools = new Map()
  const pluginCalls = []
  const handles = []
  let fiberUidSeq = 100

  const fakeMcpApply = () => {}
  const fakeConfigSchema = { isFakeMcpSchema: true }
  const fakeMcpModuleNs = {
    default: { apply: fakeMcpApply, Config: fakeConfigSchema, inject: ['tools'], name: 'dsh-mcp-client' },
    Config: fakeConfigSchema,
  }

  const loaderEntries = []
  const makeLoaderEntry = ({ id, serverName, name = '@deepseek-ai/dsh-mcp-client', disabled = false, moduleNamespace, tools }) => {
    const entry = {
      disabled,
      options: { id, name, config: serverName ? { serverName } : {} },
      updateCalls: [],
      ...(moduleNamespace ? { moduleNamespace } : {}),
      ...(tools ? { tools } : {}),
      async update(patch) {
        entry.updateCalls.push({ ...patch })
        if (patch && typeof patch.disabled === 'boolean') entry.disabled = patch.disabled
      },
    }
    loaderEntries.push(entry)
    return entry
  }

  // 按各 patch 文件里真实的 insert 自动配全局 loader entry（带全局工具，disable 后从全局工具消失）
  const loaderServerIds = new Map()
  for (const fp of effectivePatchPaths) {
    const txt = await fs.readFile(fp, 'utf8').catch(() => '')
    const parsed = txt ? YAML.parse(txt, { logLevel: 'silent' }) : []
    if (!Array.isArray(parsed)) continue
    for (const item of parsed) {
      for (const pluginItem of (Array.isArray(item?.insert) ? item.insert : [])) {
        if (pluginItem?.name !== '@deepseek-ai/dsh-mcp-client') continue
        const sn = pluginItem?.config?.serverName
        if (!sn || loaderServerIds.has(sn)) continue
        const id = pluginItem.id || `mcp-${sn}`
        loaderServerIds.set(sn, id)
        makeLoaderEntry({
          id,
          serverName: sn,
          moduleNamespace: sn === 'figma' ? fakeMcpModuleNs : undefined,
          tools: makeMcpTools(sn, opts.toolCountByServer?.[sn] ?? opts.mcpToolCount ?? 12, 'global_'),
        })
      }
    }
  }
  const moduleProviderEntry = makeLoaderEntry({ id: 'mcp-provider', serverName: undefined, moduleNamespace: fakeMcpModuleNs })

  const extraGlobalTools = opts.extraGlobalTools ?? []
  const globalTools = () => [
    { name: 'read_file', description: 'builtin tool' },
    ...loaderEntries
      .filter(e => !e.disabled && Array.isArray(e.tools))
      .flatMap(e => e.tools),
    ...extraGlobalTools,
  ]

  const agentsMap = new Map()
  const agentStates = new Map()
  const services = {
    tools: {
      getAll() { return globalTools() },
      register(def) {
        registeredTools.set(def.name, def)
        return () => { registeredTools.delete(def.name) }
      },
    },
    agents: {
      get(id) { return agentsMap.get(String(id)) },
      list() { return [...agentsMap.values()] },
      values() { return agentsMap.values() },
    },
    loader: {
      entries() { return loaderEntries[Symbol.iterator]() },
    },
  }

  const ctx = {
    get(name) { return services[name] },
    on(event, handler) {
      let list = handlers.get(event)
      if (!list) {
        list = []
        handlers.set(event, list)
      }
      list.push(handler)
      return () => {
        const idx = list.indexOf(handler)
        if (idx >= 0) list.splice(idx, 1)
      }
    },
    emit(event, ...args) {
      for (const handler of Array.from(handlers.get(event) ?? [])) handler(...args)
    },
    inject(_deps, fn) { return fn({ tools: services.tools }) },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') effectCleanups.push(cleanup)
      return cleanup
    },
  }

  const env = {
    root,
    dataDir,
    patchFilePath,
    profilePatchPath,
    effectivePatchPaths,
    ctx,
    services,
    loaderEntries,
    moduleProviderEntry,
    fakeMcpApply,
    fakeConfigSchema,
    pluginCalls,
    handles,
    restrictCalls,
    registeredTools,
    makeLoaderEntry,
    addAgent(sessionId, emitEvent = true) {
      const state = { id: sessionId, scopedTools: [] }
      const agent = {
        id: sessionId,
        session: { id: sessionId },
        ctx: {
          tools: {
            getAll() {
              return [...globalTools(), ...state.scopedTools]
            },
            restrict(...args) {
              restrictCalls.push({ sessionId, args })
              return () => {}
            },
          },
          plugin(McpClientPlugin, config) {
            const serverName = config?.serverName
            pluginCalls.push({ sessionId, serverName, config, McpClientPlugin })
            const fiber = { uid: ++fiberUidSeq }
            let disposedFlag = false
            const toolCount = opts.toolCountByServer?.[serverName] ?? opts.mcpToolCount ?? 12
            const tools = makeMcpTools(serverName, toolCount, `${sessionId}_`)
            const readyPromise = new Promise((resolve, reject) => {
              setTimeout(() => {
                if (disposedFlag) {
                  resolve(undefined)
                  return
                }
                if (opts.failMountServer === serverName) {
                  reject(new Error(`模拟 ${serverName} 连接失败`))
                  return
                }
                state.scopedTools.push(...tools)
                resolve(undefined)
              }, opts.mountDelayMs ?? 5)
            })
            readyPromise.catch(() => {})
            const handle = {
              fiber,
              disposeCount: 0,
              async dispose() {
                if (disposedFlag) return
                disposedFlag = true
                handle.disposeCount += 1
                fiber.uid = null
                state.scopedTools = state.scopedTools.filter(item => !tools.includes(item))
              },
              // oxlint-disable-next-line unicorn/no-thenable -- 模拟真实 cordis ctx.plugin 返回的 thenable wrapped fiber
              then(onFulfilled, onRejected) {
                return readyPromise.then(onFulfilled, onRejected)
              },
            }
            handles.push({ sessionId, handle, serverName, config })
            return handle
          },
        },
      }
      agentsMap.set(sessionId, agent)
      agentStates.set(sessionId, state)
      if (emitEvent) ctx.emit('agent/created', { agent, source: 'fresh' })
      return agent
    },
    agentScopedCount(sessionId, serverName) {
      const state = agentStates.get(sessionId)
      return (state?.scopedTools ?? []).filter(t => t.name.startsWith(`mcp__${serverName}__`)).length
    },
    emitUserMessage(sessionId, text, extra = {}) {
      const session = { id: sessionId }
      ctx.emit('session/event', session, {
        type: 'user/message',
        surfaceOp: 'append',
        seq: 1,
        data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
        ...extra,
      }, session, { id: sessionId })
    },
    async disposeEffects() {
      while (effectCleanups.length > 0) await effectCleanups.pop()()
    },
  }
  return env
}

function createInEnv(env, extra = {}) {
  return createContextGuard({
    ctx: env.ctx,
    dataDir: env.dataDir,
    patchFilePath: env.patchFilePath,
    watch: false,
    ...extra,
  })
}

const seedState = async (env, stateObj) => {
  await fs.mkdir(env.dataDir, { recursive: true })
  await fs.writeFile(path.join(env.dataDir, 'context-guard.json'), JSON.stringify(stateObj), 'utf8')
}

const figmaEntry = (snap) => snap.servers.find(s => s.serverName === 'figma')
const entryOf = (snap, name) => snap.servers.find(s => s.serverName === name)

const waitUntil = async (predicate, timeoutMs = 2000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error('waitUntil timed out')
}

const readParsedPatch = async (filePath) => YAML.parse(await fs.readFile(filePath, 'utf8'), { logLevel: 'silent' })

const patchHasServerInsert = (parsed, serverName) =>
  Array.isArray(parsed) && parsed.some(item =>
    Array.isArray(item?.insert) && item.insert.some(e => e?.config?.serverName === serverName),
  )

const withTempDshHome = async (root, fn) => {
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = root
  try {
    return await fn()
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
  }
}

describe('Context Guard 首启收编与 defaultMode / modeExplicit', () => {
  it('1. 干净首启（无 context-guard.json）defaultMode 默认 auto：一次启动 ready 即完成收编、config 入盘、官方 readFigmaStatus connected', async (t) => {
    const env = await makeEnv(t)
    const guard = createInEnv(env)
    t.after(() => guard.dispose())
    await guard.ready

    const snap = guard.getSnapshot('s1')
    assert.equal(snap.defaultMode, 'auto')
    const figma = figmaEntry(snap)
    assert.equal(figma.mode, 'auto')
    assert.equal(figma.acknowledged, false)
    assert.equal(figma.hasStoredConfig, true)
    assert.equal(figma.canManage, true)
    assert.equal(figma.managedInPatch, true)
    assert.equal(figma.activeForSession, false)

    const rawText = await fs.readFile(env.patchFilePath, 'utf8')
    const doc = parseDocument(rawText)
    const parsed = YAML.parse(rawText)
    assert.ok(Array.isArray(parsed))
    assert.equal(patchHasServerInsert(parsed, 'figma'), false)
    assert.ok(parsed.some(item => item && Array.isArray(item.insert) && item.insert.length === 0))
    assert.ok(doc.contents.items.some(itemNode => {
      const seq = itemNode?.get?.('insert')
      return seq && Array.isArray(seq.items) && seq.items.length === 0
    }))
    assert.ok(parsed.some(item => item?.insert?.some(e => e?.id === 'some-unrelated-plugin')), '无关插件条目保留')
    assert.ok(rawText.includes('# keep this top-level comment'))
    assert.ok(rawText.includes('# dsh home patch layer'))
    assert.match(rawText, /# Authorization:\s*Bearer\s+figu_test_initial_token_123/u)
    assert.match(rawText, /^#\s*figma-token-expires:\s*2027-03-16T16:47:39\.913Z\s*$/mu)
    assert.match(rawText, /^#\s*figma-refresh-b64:\s*\S+\s*$/mu)

    const diskState = JSON.parse(await fs.readFile(path.join(env.dataDir, 'context-guard.json'), 'utf8'))
    assert.equal(diskState.defaultMode, 'auto')
    assert.deepEqual(diskState.servers.figma.config, makeFigmaConfig(INITIAL_TOKEN))
    assert.equal(diskState.servers.figma.patchFile, env.patchFilePath)

    const figmaLoader = env.loaderEntries.find(e => e.options.id === 'mcp-figma')
    assert.equal(figmaLoader.disabled, true)
    assert.deepEqual(figmaLoader.updateCalls, [{ disabled: true }])
    const backups = await fs.readdir(path.join(env.dataDir, 'backups'))
    assert.ok(backups.some(f => f.endsWith('.bak')))

    const status = await withTempDshHome(env.root, () => readFigmaStatus())
    assert.equal(status.connected, true)
    assert.equal(status.token, INITIAL_TOKEN)
    assert.equal(status.expiresAt, INITIAL_EXPIRES)
    assert.deepEqual(status.refresh, INITIAL_REFRESH_BUNDLE)
  })

  it('1b. 持久化旧 state mode:auto 无 config 重启恢复 + 纯注释块恢复 config', async (t) => {
    // 场景 1：旧 state 有 mode:auto 无 config，磁盘有标准 insert
    const env = await makeEnv(t)
    await seedState(env, { version: 1, servers: { figma: { mode: 'auto', triggers: ['figma', 'figma.com'], acknowledged: false, updatedAt: 1 } } })
    const guard = createInEnv(env)
    t.after(() => guard.dispose())
    await guard.ready
    assert.equal(patchHasServerInsert(await readParsedPatch(env.patchFilePath), 'figma'), false)
    assert.equal(figmaEntry(guard.getSnapshot('s1')).hasStoredConfig, true)

    // 场景 2：磁盘已是注释块 `- insert: []`，state 无 config
    const commentedPatch = [
      '# dsh home patch layer',
      FIGMA_MARK_START,
      `# figma-token-expires: ${INITIAL_EXPIRES}`,
      `# figma-refresh-b64: ${INITIAL_REFRESH_B64}`,
      `# Authorization: Bearer ${INITIAL_TOKEN}`,
      '- insert: []',
      FIGMA_MARK_END,
      '',
    ].join('\n')
    const env2 = await makeEnv(t, { patchText: commentedPatch })
    await seedState(env2, { version: 1, servers: { figma: { mode: 'auto', triggers: ['figma'], acknowledged: true, updatedAt: 1 } } })
    const guard2 = createInEnv(env2)
    t.after(() => guard2.dispose())
    await guard2.ready
    const diskState = JSON.parse(await fs.readFile(path.join(env2.dataDir, 'context-guard.json'), 'utf8'))
    assert.deepEqual(diskState.servers.figma.config, {
      serverName: 'figma',
      transport: 'streamable-http',
      url: 'https://mcp.figma.com/mcp',
      headers: { Authorization: `Bearer ${INITIAL_TOKEN}` },
    })
    assert.equal(patchHasServerInsert(await readParsedPatch(env2.patchFilePath), 'figma'), false)
  })

  it('1c. defaultMode 切换与 modeExplicit 保护：未 explicit 的 server 随 defaultMode 收编/恢复，显式 keep 不被覆盖', async (t) => {
    const homeWithJira = renderStandardFigmaPatch() + [
      '- insert:',
      '    - id: mcp-jira',
      "      name: '@deepseek-ai/dsh-mcp-client'",
      '      config:',
      '        serverName: jira',
      '        url: http://127.0.0.1:9000/jira',
      '        headers:',
      '          Authorization: test-jira',
      '',
    ].join('\n')
    const env = await makeEnv(t, { patchText: homeWithJira })
    const guard = createInEnv(env)
    t.after(() => guard.dispose())
    await guard.ready

    // 默认 defaultMode:auto，未显式配置的 figma 与 jira 都被收编且 mode 为 auto
    let snap = guard.getSnapshot()
    assert.equal(snap.defaultMode, 'auto')
    assert.equal(figmaEntry(snap).mode, 'auto')
    assert.equal(entryOf(snap, 'jira').mode, 'auto')
    assert.equal(entryOf(snap, 'jira').managedInPatch, true)
    assert.equal(patchHasServerInsert(await readParsedPatch(env.patchFilePath), 'jira'), false)

    // 对 figma 显式 setMode keep → modeExplicit=true 并写回全局 patch
    const explicitKeep = await guard.applyAction({ action: 'setMode', server: 'figma', mode: 'keep' })
    assert.equal(figmaEntry(explicitKeep).mode, 'keep')
    let diskState = JSON.parse(await fs.readFile(path.join(env.dataDir, 'context-guard.json'), 'utf8'))
    assert.equal(diskState.servers.figma.modeExplicit, true)
    assert.equal(diskState.servers.jira.modeExplicit, false)
    assert.equal(patchHasServerInsert(await readParsedPatch(env.patchFilePath), 'figma'), true)

    // 再切 defaultMode 回 'auto'：figma 是 explicit keep 不被覆盖；jira（非 explicit）被收编保持 auto
    const autoAgain = await guard.applyAction({ action: 'setSettings', defaultMode: 'auto' })
    assert.equal(autoAgain.defaultMode, 'auto')
    assert.equal(figmaEntry(autoAgain).mode, 'keep')
    assert.equal(entryOf(autoAgain, 'jira').mode, 'auto')
    let parsed = await readParsedPatch(env.patchFilePath)
    assert.equal(patchHasServerInsert(parsed, 'figma'), true, 'explicit keep 的 figma 留在全局 patch')
    assert.equal(patchHasServerInsert(parsed, 'jira'), false, '非 explicit 的 jira 被收编撤下')

    // 切 defaultMode 为 keep：未 explicit 的 jira 被恢复回全局 patch，显式 keep 的 figma 不受影响
    const allKeep = await guard.applyAction({ action: 'setSettings', defaultMode: 'keep' })
    assert.equal(allKeep.defaultMode, 'keep')
    assert.equal(entryOf(allKeep, 'jira').mode, 'keep')
    assert.equal(patchHasServerInsert(await readParsedPatch(env.patchFilePath), 'jira'), true)
    assert.equal(entryOf(allKeep, 'jira').managedInPatch, false)
    parsed = await readParsedPatch(env.patchFilePath)
    assert.equal(patchHasServerInsert(parsed, 'figma'), true)
    diskState = JSON.parse(await fs.readFile(path.join(env.dataDir, 'context-guard.json'), 'utf8'))
    assert.equal(diskState.servers.jira.managedInPatch, false)
    assert.equal(diskState.servers.figma.modeExplicit, true)

    // 再切回 auto：jira 重新被收编，explicit keep 的 figma 始终不动
    await guard.applyAction({ action: 'setSettings', defaultMode: 'auto' })
    parsed = await readParsedPatch(env.patchFilePath)
    assert.equal(patchHasServerInsert(parsed, 'figma'), true)
    assert.equal(patchHasServerInsert(parsed, 'jira'), false)

    await assert.rejects(() => guard.applyAction({ action: 'setSettings', defaultMode: 'bogus' }), /defaultMode/u)
  })

  it('1d. loadState 对旧版无 modeExplicit 字段兼容：旧 keep 视为 explicit，旧 auto figma 视为非 explicit', async (t) => {
    const env = await makeEnv(t)
    await seedState(env, {
      version: 1,
      defaultMode: 'auto',
      servers: {
        figma: { mode: 'auto', triggers: ['figma'], acknowledged: true, updatedAt: 1 },
        jira: { mode: 'keep', triggers: ['jira'], acknowledged: true, updatedAt: 1 },
      },
    })
    const env2 = env
    await fs.writeFile(env2.patchFilePath, renderStandardFigmaPatch() + '- insert:\n    - id: mcp-jira\n      name: "@deepseek-ai/dsh-mcp-client"\n      config:\n        serverName: jira\n', 'utf8')
    const guard = createInEnv(env)
    t.after(() => guard.dispose())
    await guard.ready
    const snap = guard.getSnapshot()
    // jira 旧 mode:keep → explicit keep 不被收编；figma 旧 auto 非 explicit → 默认 auto 收编
    assert.equal(entryOf(snap, 'jira').mode, 'keep')
    assert.equal(patchHasServerInsert(await readParsedPatch(env.patchFilePath), 'jira'), true)
    assert.equal(patchHasServerInsert(await readParsedPatch(env.patchFilePath), 'figma'), false)

    await guard.applyAction({ action: 'setSettings', defaultMode: 'keep' })
    assert.equal(patchHasServerInsert(await readParsedPatch(env.patchFilePath), 'figma'), true)
  })

  it('parsePatchServerNames 与 resolveProfileName 纯函数', () => {
    assert.deepEqual(
      parsePatchServerNames('# serverName: commented\r\nserverName: figma\nother:\n  serverName: "my-mcp"\nnote: "serverName: ghost"\nkey: value # serverName: ghost2\n'),
      ['figma', 'my-mcp'],
    )
    assert.equal(resolveProfileName(['node', 'app', '--profile', 'work'], {}), 'work')
    assert.equal(resolveProfileName(['node', 'app', '--profile=game'], {}), 'game')
    assert.equal(resolveProfileName(['node', 'app'], { DSH_PROFILE: 'envprof' }), 'envprof')
    assert.equal(resolveProfileName(['node', 'app'], {}), 'desktop')
  })
})

describe('Context Guard 多 patch 文件（home + profile）扫描与收编', () => {
  it('2. profile patch 被正确识别来源与 canManage；只收编指定 server，不动另一个 patch 与非目标 insert', async (t) => {
    const env = await makeEnv(t, { profilePatchText: renderProfilePatch() })
    // 预置 defaultMode: 'ask'，避免默认 auto 把所有 patch server 在启动时收编（先验证按需手动模式隔离）
    await seedState(env, { defaultMode: 'ask', servers: {} })
    const guard = createInEnv(env, { patchFilePaths: env.effectivePatchPaths })
    t.after(() => guard.dispose())
    await guard.ready

    const profileBefore = await fs.readFile(env.profilePatchPath, 'utf8')
    assert.ok(guard.patchPaths.includes(env.patchFilePath) && guard.patchPaths.includes(env.profilePatchPath))

    let snap = guard.getSnapshot()
    assert.equal(entryOf(snap, 'figma').mode, 'ask')
    const concatInit = entryOf(snap, 'concat')
    assert.ok(concatInit, 'profile patch 中的 concat 必须出现在扫描快照')
    assert.equal(concatInit.canManage, true)
    assert.equal(concatInit.configFile, env.profilePatchPath)
    assert.ok(concatInit.source.includes('profiles/desktop/cordis.patch.yml') || concatInit.source.includes('cordis.patch.yml'))
    assert.equal(entryOf(snap, 'magpie_h3').canManage, true)
    assert.equal(entryOf(snap, 'minimax-design').canManage, true)
    // 监听文件的备份目录尚不存在：还没有写任何 patch
    assert.equal(await fs.readFile(env.profilePatchPath, 'utf8'), profileBefore)

    // 1) 收编 figma（在 home patch）：只改 home patch，profile patch 字节完全不变
    await guard.applyAction({ action: 'setMode', server: 'figma', mode: 'auto' })
    assert.equal(patchHasServerInsert(await readParsedPatch(env.patchFilePath), 'figma'), false)
    assert.equal(await fs.readFile(env.profilePatchPath, 'utf8'), profileBefore)
    assert.equal(env.loaderEntries.find(e => e.options.id === 'mcp-concat').disabled, false)

    // 2) 对 concat setMode auto：收编 profile patch 中 concat，保留同 insert 里的 magpie_h3 / minimax-design 与注释，home patch 字节不变
    const homeBeforeConcat = await fs.readFile(env.patchFilePath, 'utf8')
    const concatAutoSnap = await guard.applyAction({ action: 'setMode', server: 'concat', mode: 'auto' })
    const homeAfterConcat = await fs.readFile(env.patchFilePath, 'utf8')
    assert.equal(homeAfterConcat, homeBeforeConcat, '收编 profile 的 concat 绝不动 home patch')

    const profileAfterConcatRaw = await fs.readFile(env.profilePatchPath, 'utf8')
    const profileParsed = YAML.parse(profileAfterConcatRaw, { logLevel: 'silent' })
    assert.equal(patchHasServerInsert(profileParsed, 'concat'), false)
    assert.equal(patchHasServerInsert(profileParsed, 'magpie_h3'), true)
    assert.equal(patchHasServerInsert(profileParsed, 'minimax-design'), true)
    assert.ok(profileAfterConcatRaw.includes('# profile desktop patch with comments'))
    assert.ok(profileAfterConcatRaw.includes('# trailing profile comment'))

    const concatEntry = entryOf(concatAutoSnap, 'concat')
    assert.equal(concatEntry.mode, 'auto')
    assert.equal(concatEntry.hasStoredConfig, true)
    assert.equal(concatEntry.managedInPatch, true)
    const diskState = JSON.parse(await fs.readFile(path.join(env.dataDir, 'context-guard.json'), 'utf8'))
    assert.equal(diskState.servers.concat.patchFile, env.profilePatchPath)
    assert.deepEqual(diskState.servers.concat.config.args, ['/opt/concat/server.js', '--stdio'])
    assert.equal(diskState.servers.concat.config.command, 'node')
    assert.equal(diskState.servers.concat.config.env.CONCAT_API_KEY, 'secret-key-123')
    assert.equal(env.loaderEntries.find(e => e.options.id === 'mcp-concat').disabled, true)
    assert.equal(env.loaderEntries.find(e => e.options.id === 'mcp-magpie-h3').disabled, false)

    // 3) concat 切回 keep：写回它原来的 profile patch（不是 home patch）
    await guard.applyAction({ action: 'setMode', server: 'concat', mode: 'keep' })
    assert.equal(patchHasServerInsert(await readParsedPatch(env.profilePatchPath), 'concat'), true)
    assert.equal(await fs.readFile(env.patchFilePath, 'utf8'), homeAfterConcat)

    // 4) 纯运行时注入 server：canManage=false，source 标运行时
    const env2 = await makeEnv(t, { extraGlobalTools: [{ name: 'mcp__hubonly__ping' }], profilePatchText: renderProfilePatch() })
    const guard2 = createInEnv(env2, { patchFilePaths: env2.effectivePatchPaths })
    t.after(() => guard2.dispose())
    const rt = entryOf(guard2.getSnapshot(), 'hubonly')
    assert.equal(rt.canManage, false)
    assert.equal(rt.hasStoredConfig, false)
    assert.equal(rt.mode, 'keep')
    assert.ok(rt.source.includes('运行时插件提供'))
  })

  it('3. 默认 defaultMode:auto 下多 patch 启动自动收编所有可管理 auto server（含 profile），canManage:false 的不动；默认路径推导', async (t) => {
    const env = await makeEnv(t, { profilePatchText: renderProfilePatch() })
    const guard = createInEnv(env, { patchFilePaths: env.effectivePatchPaths })
    t.after(() => guard.dispose())
    await guard.ready

    const homeParsed = await readParsedPatch(env.patchFilePath)
    const profileParsed = await readParsedPatch(env.profilePatchPath)
    assert.equal(patchHasServerInsert(homeParsed, 'figma'), false)
    assert.equal(patchHasServerInsert(profileParsed, 'concat'), false)
    assert.equal(patchHasServerInsert(profileParsed, 'magpie_h3'), false)
    assert.equal(patchHasServerInsert(profileParsed, 'minimax-design'), false)

    const diskState = JSON.parse(await fs.readFile(path.join(env.dataDir, 'context-guard.json'), 'utf8'))
    for (const sn of ['figma', 'concat', 'magpie_h3', 'minimax-design']) {
      assert.ok(diskState.servers[sn]?.config?.serverName === sn, `${sn} config 完整捕获`)
      assert.equal(entryOf(guard.getSnapshot(), sn).mode, 'auto')
      assert.equal(entryOf(guard.getSnapshot(), sn).canManage, true)
    }
    assert.equal(diskState.servers.concat.config.command, 'node')
    assert.equal(env.loaderEntries.filter(e => e.options.config?.serverName && !e.disabled).length, 0)

    // 默认 patchFilePaths 推导（不传 patchFilePath / patchFilePaths）：用临时 DSH_HOME + DSH_PROFILE
    const prevHome = process.env.DSH_HOME
    const prevProfile = process.env.DSH_PROFILE
    try {
      const dshHome = path.join(env.root, 'fake-dsh-home')
      const profDir = path.join(dshHome, 'profiles', 'customprof')
      await fs.mkdir(profDir, { recursive: true })
      await fs.writeFile(path.join(dshHome, 'cordis.patch.yml'), '# home\n- insert: []\n')
      await fs.writeFile(path.join(profDir, 'cordis.patch.yml'), '# prof\n- insert: []\n')
      process.env.DSH_HOME = dshHome
      process.env.DSH_PROFILE = 'customprof'
      const g2 = createContextGuard({ ctx: env.ctx, dataDir: path.join(dshHome, 'data'), watch: false })
      try {
        await g2.ready
        assert.deepEqual(g2.patchPaths, [path.join(dshHome, 'cordis.patch.yml'), path.join(profDir, 'cordis.patch.yml')])
      } finally {
        await g2.dispose()
      }
    } finally {
      if (prevHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevHome
      if (prevProfile === undefined) delete process.env.DSH_PROFILE
      else process.env.DSH_PROFILE = prevProfile
    }
  })

  it('3b. profile patch 含 !!js 标签时 AST 收编不 stderr 告警且完整保留 !!js 标签', async (t) => {
    const profileWithJs = [
      '- insert:',
      '    - id: mcp-concat',
      "      name: '@deepseek-ai/dsh-mcp-client'",
      '      config:',
      '        serverName: concat',
      '        command: node',
      '    - id: other-plugin',
      "      name: 'dsh-other'",
      '      disabled: !!js process.platform === \'win32\'',
      '      config:',
      '        path: !!js dshHomePath(\'skills\')',
      '',
    ].join('\n')
    const env = await makeEnv(t, { profilePatchText: profileWithJs })
    await seedState(env, { defaultMode: 'ask', servers: {} })
    const guard = createInEnv(env, { patchFilePaths: env.effectivePatchPaths })
    t.after(() => guard.dispose())

    await guard.applyAction({ action: 'setMode', server: 'concat', mode: 'auto' })
    const raw = await fs.readFile(env.profilePatchPath, 'utf8')
    assert.ok(raw.includes("disabled: !!js process.platform === 'win32'"), '其它插件的 !!js disabled 原样保留')
    assert.ok(raw.includes("path: !!js dshHomePath('skills')"), '其它插件的 !!js path 原样保留')
    assert.equal(patchHasServerInsert(YAML.parse(raw, { logLevel: 'silent' }), 'concat'), false)
  })

  it('3c. patch insert 已不在但 loader entry 内存仍有完整 config 时，回退从 loader entry 恢复 config 并禁用全局实例', async (t) => {
    const env = await makeEnv(t)
    const concatLoader = env.makeLoaderEntry({ id: 'mcp-concat', serverName: 'concat', disabled: false })
    concatLoader.options.config = {
      serverName: 'concat',
      command: 'node',
      args: ['/opt/concat/server.js'],
      env: { API_KEY: 'from-loader' },
      toolCallTimeoutMs: 45000,
    }
    await seedState(env, {
      defaultMode: 'ask',
      servers: { concat: { mode: 'auto', modeExplicit: true, triggers: ['concat'], acknowledged: true, updatedAt: 1 } },
    })
    const guard = createInEnv(env, { patchFilePaths: env.effectivePatchPaths })
    t.after(() => guard.dispose())
    await guard.ready

    const snap = entryOf(guard.getSnapshot(), 'concat')
    assert.equal(snap.hasStoredConfig, true)
    assert.equal(snap.mode, 'auto')
    const diskState = JSON.parse(await fs.readFile(path.join(env.dataDir, 'context-guard.json'), 'utf8'))
    assert.equal(diskState.servers.concat.config.command, 'node')
    assert.deepEqual(diskState.servers.concat.config.args, ['/opt/concat/server.js'])
    assert.equal(diskState.servers.concat.config.env.API_KEY, 'from-loader')
    assert.equal(concatLoader.disabled, true)
  })
})

describe('Context Guard 快照真实性与按需挂载/卸载核心', () => {
  it('4. activeForSession / toolCount 如实反映真实可见工具，knownToolCount 记住挂载或全局工具数（含持久化）', async (t) => {
    const env = await makeEnv(t, { mcpToolCount: 60, toolCountByServer: { figma: 60 } })
    // 初始 defaultMode: 'keep' → 全局 60 工具未收编，activeForSession 如实为 true
    await seedState(env, { defaultMode: 'keep', servers: {} })
    env.addAgent('s1')
    env.addAgent('s2')
    const guard = createInEnv(env)
    await guard.ready

    const beforeRetract = figmaEntry(guard.getSnapshot('s1'))
    assert.equal(beforeRetract.activeForSession, true, '全局未收编仍挂着 60 工具时 activeForSession 应为 true')
    assert.equal(beforeRetract.toolCount, 60)
    assert.equal(beforeRetract.knownToolCount, 60)

    // 切 auto 收编后：s1 未挂载 → activeForSession false、toolCount 0，knownToolCount 60
    await guard.applyAction({ action: 'setMode', server: 'figma', mode: 'auto' })
    const afterRetract = figmaEntry(guard.getSnapshot('s1'))
    assert.equal(afterRetract.activeForSession, false)
    assert.equal(afterRetract.toolCount, 0)
    assert.equal(afterRetract.knownToolCount, 60)

    // s1 挂载 60 工具：s1 60/true，s2 仍为 0/false（不借用 s1 的数量），未传 sessionId 全局 toolCount 为 0
    await guard.applyAction({ action: 'enableForSession', server: 'figma', sessionId: 's1', enabled: true })
    const s1Snap = figmaEntry(guard.getSnapshot('s1'))
    const s2Snap = figmaEntry(guard.getSnapshot('s2'))
    assert.equal(s1Snap.activeForSession, true)
    assert.equal(s1Snap.toolCount, 60)
    assert.equal(s1Snap.mountedStatus, 'connected')
    assert.equal(s1Snap.mountedSessionsCount, 1)
    assert.equal(s2Snap.activeForSession, false)
    assert.equal(s2Snap.toolCount, 0)
    assert.equal(s2Snap.knownToolCount, 60)
    assert.equal(figmaEntry(guard.getSnapshot()).toolCount, 0)

    // 卸载 s1 后：toolCount 回到 0，knownToolCount 仍 60，重启实例持久化后仍 60
    await guard.applyAction({ action: 'enableForSession', server: 'figma', sessionId: 's1', enabled: false })
    const offSnap = figmaEntry(guard.getSnapshot('s1'))
    assert.equal(offSnap.toolCount, 0)
    assert.equal(offSnap.activeForSession, false)
    assert.equal(offSnap.knownToolCount, 60)
    await guard.dispose()

    const g2 = createInEnv(env)
    t.after(() => g2.dispose())
    await g2.ready
    const reloaded = figmaEntry(g2.getSnapshot('s1'))
    assert.equal(reloaded.knownToolCount, 60)
    assert.equal(reloaded.toolCount, 0)
  })

  it('5. 不挂全局与真按需挂载：收编后无 restrict/无 plugin，enableForSession 只挂当前 session', async (t) => {
    const env = await makeEnv(t)
    env.addAgent('s1')
    env.addAgent('s2')
    const guard = createInEnv(env)
    t.after(() => guard.dispose())
    await guard.ready

    // 收编完成但尚未挂载任何对话：全局工具为 0，无 restrict / agent.ctx.plugin 调用
    assert.equal(env.pluginCalls.length, 0)
    assert.equal(env.restrictCalls.length, 0)
    assert.equal(guard.sessionMounts.size, 0)
    assert.equal(env.services.tools.getAll().some(t => t.name.startsWith('mcp__figma__')), false)
    assert.equal(figmaEntry(guard.getSnapshot('s1')).activeForSession, false)

    const onSnap = await guard.applyAction({ action: 'enableForSession', server: 'figma', sessionId: 's1', enabled: true })
    const figma = figmaEntry(onSnap)
    assert.equal(figma.activeForSession, true)
    assert.equal(figma.mountedStatus, 'connected')
    assert.equal(figma.mountedSessionsCount, 1)
    assert.equal(figma.sessionOverride, true)
    assert.equal(env.pluginCalls.length, 1)
    assert.equal(env.pluginCalls[0].McpClientPlugin.Config, env.fakeConfigSchema)
    assert.equal(env.pluginCalls[0].config.failOnStartupError, true)
    assert.equal(env.pluginCalls[0].config.headers.Authorization, `Bearer ${INITIAL_TOKEN}`)
    assert.equal(env.agentScopedCount('s1', 'figma'), 12)
    assert.equal(env.agentScopedCount('s2', 'figma'), 0)
    assert.equal(env.restrictCalls.length, 0)
  })

  it('6. 并发去重：同时 3 次 ensureMounted / enableForSession 只调用 1 次 agent.ctx.plugin', async (t) => {
    const env = await makeEnv(t, { mountDelayMs: 30 })
    const agent = env.addAgent('s1')
    const guard = createInEnv(env)
    t.after(() => guard.dispose())
    await guard.ready

    const [r1, r2, r3] = await Promise.all([
      guard.ensureMounted('s1', 'figma', { agent }),
      guard.ensureMounted('s1', 'figma'),
      guard.applyAction({ action: 'enableForSession', server: 'figma', sessionId: 's1', enabled: true }),
    ])
    assert.equal(r1.ok, true)
    assert.equal(r2.ok, true)
    assert.equal(figmaEntry(r3).mountedStatus, 'connected')
    assert.equal(env.pluginCalls.length, 1)
    assert.equal(env.handles.length, 1)
    assert.equal(env.agentScopedCount('s1', 'figma'), 12)
  })

  it('7. 用户消息命中 triggers 只挂载对应会话；kt_load_mcp_tools 成功/失败 schema 形状正确且 description 通用', async (t) => {
    const env = await makeEnv(t, { profilePatchText: renderProfilePatch() })
    await seedState(env, { defaultMode: 'auto', servers: { jira: { mode: 'keep', modeExplicit: true, triggers: ['jira'], acknowledged: true, updatedAt: 1 } } })
    env.addAgent('s1')
    env.addAgent('s2')
    const guard = createInEnv(env, { patchFilePaths: env.effectivePatchPaths })
    t.after(() => guard.dispose())
    await guard.ready

    const toolDef = env.registeredTools.get(LOAD_MCP_TOOL_NAME)
    assert.ok(toolDef.description.includes('当前可加载的服务'))
    assert.ok(toolDef.description.includes('figma') && toolDef.description.includes('concat'), 'description 应列出可用按需 server')

    env.emitUserMessage('s1', '帮我看一下 https://www.Figma.com/design/abc123')
    await waitUntil(() => figmaEntry(guard.getSnapshot('s1')).mountedStatus === 'connected')
    assert.equal(env.agentScopedCount('s1', 'figma'), 12)
    assert.equal(env.agentScopedCount('s2', 'figma'), 0)

    // 非真实 user 消息不触发 s2 挂载
    env.emitUserMessage('s2', 'figma.com', { data: { role: 'user', source: { kind: 'skill-catalog' }, content: [{ type: 'text', text: 'figma.com' }] } })
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(env.agentScopedCount('s2', 'figma'), 0)

    // kt_load_mcp_tools 成功挂载到另一 server（concat），另一对话仍看不到
    const res = await toolDef.execute({ server: 'concat' }, { agent: env.ctx.get('agents').get('s1') })
    assert.equal(res.ok, true)
    assert.equal(res.server, 'concat')
    assert.equal(res.toolCount, 12)
    assert.ok(res.loadedTools.every(n => n.startsWith('mcp__concat__')))

    const failRes = await toolDef.execute({ server: 'not-exist-server' }, { agent: env.ctx.get('agents').get('s1') })
    assert.deepEqual(Object.keys(failRes).sort(), ['loadedTools', 'message', 'ok', 'server', 'toolCount'])
    assert.equal(failRes.ok, false)
    assert.equal(typeof failRes.message, 'string')
  })

  it('8. 挂载失败给 mountedStatus:error + mountError，action 快照仍 ok', async (t) => {
    const env = await makeEnv(t, { failMountServer: 'figma' })
    env.addAgent('s1')
    const guard = createInEnv(env)
    t.after(() => guard.dispose())
    await guard.ready

    const snap = await guard.applyAction({ action: 'enableForSession', server: 'figma', sessionId: 's1', enabled: true })
    const figma = figmaEntry(snap)
    assert.equal(figma.mountedStatus, 'error')
    assert.match(figma.mountError, /连接失败/u)
    assert.equal(figma.activeForSession, false)
  })

  it('9. 真卸载：enableForSession false、agent/disposed、guard.dispose 与 ctx.effect 清理全部 handle', async (t) => {
    const env = await makeEnv(t)
    env.addAgent('s1')
    env.addAgent('s2')
    const guard = createInEnv(env)
    t.after(() => guard.dispose())
    await guard.ready

    await guard.applyAction({ action: 'enableForSession', server: 'figma', sessionId: 's1', enabled: true })
    await guard.applyAction({ action: 'enableForSession', server: 'figma', sessionId: 's2', enabled: true })
    assert.equal(env.handles.length, 2)

    await guard.applyAction({ action: 'enableForSession', server: 'figma', sessionId: 's1', enabled: false })
    assert.equal(env.handles[0].handle.disposeCount, 1)
    assert.equal(env.agentScopedCount('s1', 'figma'), 0)
    assert.equal(figmaEntry(guard.getSnapshot('s1')).mountedStatus, 'unmounted')
    assert.equal(env.agentScopedCount('s2', 'figma'), 12)

    env.ctx.emit('agent/disposed', { agent: env.ctx.get('agents').get('s2') })
    await waitUntil(() => env.handles[1].handle.disposeCount === 1)
    assert.equal(guard.sessionMounts.get('s2'), undefined)

    await guard.applyAction({ action: 'enableForSession', server: 'figma', sessionId: 's1', enabled: true })
    await guard.applyAction({ action: 'enableForSession', server: 'figma', sessionId: 's2', enabled: true })
    await guard.dispose()
    assert.ok(env.handles.every(h => h.handle.fiber.uid === null))

    // ctx.effect 路径
    const env2 = await makeEnv(t)
    env2.addAgent('s1')
    const g2 = createInEnv(env2)
    await g2.ready
    await g2.applyAction({ action: 'enableForSession', server: 'figma', sessionId: 's1', enabled: true })
    await env2.disposeEffects()
    assert.equal(env2.handles[0].handle.disposeCount, 1)
  })

  it('10. 回写再收编（官方 writeFigmaPatch 新 token）：patch 再次 insert: []、state 新 token、新 loader entry 禁用、幂等', async (t) => {
    const env = await makeEnv(t)
    const guard = createInEnv(env)
    t.after(() => guard.dispose())
    await guard.ready

    const newToken = 'figu_refreshed_new_token_999'
    const newExpires = '2027-06-01T00:00:00.000Z'
    const newRefresh = { client_id: 'cid2', client_secret: 'sec2', refresh_token: 'refresh2' }
    await withTempDshHome(env.root, () => writeFigmaPatch(makeFigmaConfig(newToken), newExpires, newRefresh))
    const newGlobalEntry = env.makeLoaderEntry({ id: 'mcp-figma', serverName: 'figma' })

    assert.equal(patchHasServerInsert(await readParsedPatch(env.patchFilePath), 'figma'), true)
    await guard.reconcileFromPatch()

    const rawAfter = await fs.readFile(env.patchFilePath, 'utf8')
    const parsed = YAML.parse(rawAfter)
    assert.equal(patchHasServerInsert(parsed, 'figma'), false)
    assert.ok(parsed.some(item => Array.isArray(item?.insert) && item.insert.length === 0))
    const diskState = JSON.parse(await fs.readFile(path.join(env.dataDir, 'context-guard.json'), 'utf8'))
    assert.equal(diskState.servers.figma.config.headers.Authorization, `Bearer ${newToken}`)
    assert.equal(newGlobalEntry.disabled, true)
    assert.deepEqual(newGlobalEntry.updateCalls, [{ disabled: true }])

    const afterStatus = await withTempDshHome(env.root, () => readFigmaStatus())
    assert.equal(afterStatus.connected, true)
    assert.equal(afterStatus.token, newToken)
    assert.equal(afterStatus.expiresAt, newExpires)
    assert.deepEqual(afterStatus.refresh, newRefresh)

    await guard.reconcileFromPatch()
    assert.equal(await fs.readFile(env.patchFilePath, 'utf8'), rawAfter)
    assert.equal(newGlobalEntry.updateCalls.length, 1)
  })

  it('11. 切回 keep：写回标准块并卸载按需实例，reconcile 不再撤；keep 下 reconcile 不会动它', async (t) => {
    const env = await makeEnv(t)
    env.addAgent('s1')
    const guard = createInEnv(env)
    t.after(() => guard.dispose())
    await guard.ready
    await guard.applyAction({ action: 'enableForSession', server: 'figma', sessionId: 's1', enabled: true })

    const keepSnap = await guard.applyAction({ action: 'setMode', server: 'figma', mode: 'keep', sessionId: 's1' })
    assert.equal(figmaEntry(keepSnap).mode, 'keep')
    assert.equal(figmaEntry(keepSnap).managedInPatch, false)
    assert.equal(figmaEntry(keepSnap).activeForSession, true, 'loader entry 支持 update 时 keep 立即恢复全局挂载')
    assert.deepEqual(env.loaderEntries.find(e => e.options.id === 'mcp-figma').updateCalls.at(-1), { disabled: false })
    assert.equal(env.handles[0].handle.disposeCount, 1)

    const rawKeep = await fs.readFile(env.patchFilePath, 'utf8')
    assert.equal(patchHasServerInsert(YAML.parse(rawKeep), 'figma'), true)
    assert.match(rawKeep, /^\s*Authorization: Bearer /mu)

    // 模拟 HMR 拉起全局 loader entry → activeForSession 变 true
    env.loaderEntries.find(e => e.options.id === 'mcp-figma').disabled = false
    assert.equal(figmaEntry(guard.getSnapshot('s1')).activeForSession, true)

    await guard.reconcileFromPatch()
    assert.equal(await fs.readFile(env.patchFilePath, 'utf8'), rawKeep)
    const status = await withTempDshHome(env.root, () => readFigmaStatus())
    assert.equal(status.connected, true)
  })

  it('12. 闲置卸载：过期 lastUsedAt 自动卸载并清 override；0 禁用闲置卸载；持久化重启一致', async (t) => {
    const env = await makeEnv(t)
    env.addAgent('s1')
    const guard = createInEnv(env)
    t.after(() => guard.dispose())
    await guard.ready
    await guard.applyAction({ action: 'enableForSession', server: 'figma', sessionId: 's1', enabled: true })

    guard.sessionMounts.get('s1').get('figma').lastUsedAt = Date.now() - 31 * 60000
    await guard._runIdleCheck()
    assert.equal(env.handles[0].handle.disposeCount, 1)
    assert.equal(figmaEntry(guard.getSnapshot('s1')).sessionOverride, false)
    assert.equal(figmaEntry(guard.getSnapshot('s1')).mountedStatus, 'unmounted')

    const zeroSnap = await guard.applyAction({ action: 'setSettings', idleUnloadMinutes: 0 })
    assert.equal(zeroSnap.idleUnloadMinutes, 0)
    await guard.applyAction({ action: 'enableForSession', server: 'figma', sessionId: 's1', enabled: true })
    guard.sessionMounts.get('s1').get('figma').lastUsedAt = Date.now() - 999 * 60000
    await guard._runIdleCheck()
    assert.equal(figmaEntry(guard.getSnapshot('s1')).mountedStatus, 'connected')

    await guard.applyAction({ action: 'setSettings', idleUnloadMinutes: 12 })
    await guard.applyAction({ action: 'setTriggers', server: 'figma', triggers: [' Figma.com ', 'FIGMA', ' 设计稿 ', ''] })
    await guard.dispose()
    const g2 = createInEnv(env)
    t.after(() => g2.dispose())
    await g2.ready
    const snap2 = g2.getSnapshot()
    assert.equal(snap2.idleUnloadMinutes, 12)
    assert.deepEqual(figmaEntry(snap2).triggers, ['figma.com', 'figma', '设计稿'])
  })

  it('磁盘 state 被外部补齐 config 后，getSnapshot 自动重读并使 canManage 恢复 true', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-cg-extreload-'))
    t.after(() => fs.rm(root, { recursive: true, force: true }))
    const patchFilePath = path.join(root, 'cordis.patch.yml')
    await fs.writeFile(patchFilePath, '# --- figma-mcp managed (auto-generated; do not edit) ---\n# figma-token-expires: 2027-03-16T16:47:39.913Z\n# Authorization: Bearer tok1\n- insert: []\n# --- end figma-mcp managed ---\n', 'utf8')
    const storePath = path.join(root, 'data', 'context-guard.json')
    await fs.mkdir(path.dirname(storePath), { recursive: true })
    await fs.writeFile(storePath, JSON.stringify({ version: 2, defaultMode: 'auto', servers: { jira: { mode: 'auto', acknowledged: true, triggers: ['jira'], updatedAt: Date.now() } } }), 'utf8')
    const guard = createContextGuard({
      ctx: { get: () => undefined, on: () => () => {} },
      dataDir: path.join(root, 'data'),
      patchFilePaths: [patchFilePath],
      watch: false,
    })
    t.after(() => guard.dispose())
    const before = guard.getSnapshot().servers.find(s => s.serverName === 'jira')
    assert.equal(before.hasStoredConfig, false)
    assert.equal(before.canManage, false)

    const syncFs = await import('node:fs')
    const external = JSON.parse(syncFs.readFileSync(storePath, 'utf8'))
    external.servers.jira.config = { serverName: 'jira', transport: 'streamable-http', url: 'https://example.test/mcp', headers: { Authorization: 'Bearer x' } }
    syncFs.writeFileSync(storePath, JSON.stringify(external))
    const future = new Date(Date.now() + 5000)
    syncFs.utimesSync(storePath, future, future)

    const after = guard.getSnapshot().servers.find(s => s.serverName === 'jira')
    assert.equal(after.hasStoredConfig, true)
    assert.equal(after.canManage, true)
    assert.equal(after.mode, 'auto')
    assert.equal(after.managedInPatch, true)
  })

  it('13. tidyCall 集成：contextGuardGet / contextGuardAction 返回 { ok:true, json } 且含全部新字段', async (t) => {
    const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'kt-cg-home-'))
    t.after(() => fs.rm(tempHome, { recursive: true, force: true }))
    await fs.writeFile(path.join(tempHome, 'cordis.patch.yml'), '# test home patch\n- insert: []\n', 'utf8')

    const prevHome = process.env.DSH_HOME
    process.env.DSH_HOME = tempHome
    let app
    try {
      app = await mountPlugin({})
    } finally {
      if (prevHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevHome
    }
    t.after(() => app.dispose())

    const remote = app.root.get('ktRewind')
    const rawGet = await remote.tidyCall(JSON.stringify({ op: 'contextGuardGet' }))
    assert.equal(rawGet.ok, true)
    const data = JSON.parse(rawGet.json)
    assert.equal(data.idleUnloadMinutes, 30)
    assert.equal(data.defaultMode, 'auto')

    const rawAct = await remote.tidyCall(JSON.stringify({ op: 'contextGuardAction', action: 'setSettings', idleUnloadMinutes: 45, defaultMode: 'ask' }))
    assert.equal(rawAct.ok, true)
    assert.equal(JSON.parse(rawAct.json).idleUnloadMinutes, 45)
    assert.equal(JSON.parse(rawAct.json).defaultMode, 'ask')

    const rawBadDefault = await remote.tidyCall(JSON.stringify({ op: 'contextGuardAction', action: 'setSettings', defaultMode: 'invalid' }))
    assert.equal(rawBadDefault.ok, false)

    const rawBad = await remote.tidyCall(JSON.stringify({ op: 'contextGuardAction', action: 'not-a-real-action' }))
    assert.equal(rawBad.ok, false)
    assert.equal(typeof rawBad.error, 'string')
  })

  it('14. 多目录 fs.watch：watch:true 时 profile patch 被外部写回 auto server 后防抖自动收编，dispose 关闭全部 watcher', async (t) => {
    const env = await makeEnv(t, { profilePatchText: renderProfilePatch() })
    await seedState(env, { defaultMode: 'ask', servers: { concat: { mode: 'auto', modeExplicit: true, triggers: ['concat'], acknowledged: true, updatedAt: 1 } } })
    const guard = createInEnv(env, { patchFilePaths: env.effectivePatchPaths, watch: true })
    t.after(() => guard.dispose())
    await guard.ready
    assert.equal(patchHasServerInsert(await readParsedPatch(env.profilePatchPath), 'concat'), false)

    // 外部把 concat insert 写回 profile patch（watcher 监听 profile 目录自动防抖收编）
    const externalProfile = renderProfilePatch()
    await fs.writeFile(env.profilePatchPath, externalProfile, 'utf8')
    await waitUntil(async () => {
      const nowText = await fs.readFile(env.profilePatchPath, 'utf8')
      return nowText !== externalProfile && !patchHasServerInsert(await readParsedPatch(env.profilePatchPath), 'concat')
    }, 5000)
    await new Promise(resolve => setTimeout(resolve, 800))
    assert.equal(patchHasServerInsert(await readParsedPatch(env.profilePatchPath), 'concat'), false)
    await guard.dispose()
  })

  it('15. 触发词边界：git 不命中 digital，单字符 ASCII 触发词不命中，magpie_web_search 默认仍可命中', async (t) => {
    const patchText = [
      '# dsh home patch layer',
      '- insert: []',
      '',
    ].join('\n')
    const env = await makeEnv(t, { patchText })
    await seedState(env, {
      defaultMode: 'auto',
      servers: {
        git: { mode: 'auto', modeExplicit: true, acknowledged: true, triggers: ['git'], config: { serverName: 'git', command: 'node', args: ['git-mcp.js'] } },
        magpie_web_search: { mode: 'auto', modeExplicit: true, acknowledged: true, config: { serverName: 'magpie_web_search', command: 'node', args: ['magpie.js'] } },
      },
    })
    const guard = createInEnv(env, { patchFilePaths: env.effectivePatchPaths })
    t.after(() => guard.dispose())
    await guard.ready
    env.addAgent('s1', false)

    const snap = guard.getSnapshot('s1')
    const magpie = snap.servers.find(s => s.serverName === 'magpie_web_search')
    assert.deepEqual(magpie.triggers, ['magpie_web_search', 'magpie'])

    env.emitUserMessage('s1', 'digital camera settings')
    await new Promise(resolve => setTimeout(resolve, 40))
    assert.equal(env.pluginCalls.some(c => c.sessionId === 's1' && c.serverName === 'git'), false)

    // 单字符 ASCII 触发词（旧 state 里可能残留）不命中
    await guard.applyAction({ action: 'setTriggers', server: 'git', triggers: ['g'], sessionId: 's1' })
    env.emitUserMessage('s1', 'gggggg')
    await new Promise(resolve => setTimeout(resolve, 40))
    assert.equal(env.pluginCalls.some(c => c.sessionId === 's1' && c.serverName === 'git'), false)

    await guard.applyAction({ action: 'setTriggers', server: 'git', triggers: ['git'], sessionId: 's1' })
    env.emitUserMessage('s1', 'please run git status')
    await waitUntil(() => env.pluginCalls.some(c => c.sessionId === 's1' && c.serverName === 'git'), 2000)
    assert.equal(env.pluginCalls.some(c => c.sessionId === 's1' && c.serverName === 'git'), true)

    env.emitUserMessage('s1', 'check magpie_web_search results')
    await waitUntil(() => env.pluginCalls.some(c => c.sessionId === 's1' && c.serverName === 'magpie_web_search'), 2000)
    assert.equal(env.pluginCalls.some(c => c.sessionId === 's1' && c.serverName === 'magpie_web_search'), true)
  })

  it('16. figma 只从受管块取 token/url，不串用其它 server 的 Authorization 与 url', async (t) => {
    const patchText = [
      '# dsh home patch layer',
      FIGMA_MARK_START,
      `# figma-token-expires: ${INITIAL_EXPIRES}`,
      '# Authorization: Bearer figma_block_only_token',
      '- insert: []',
      FIGMA_MARK_END,
      '- insert:',
      '    - id: mcp-other',
      "      name: '@deepseek-ai/dsh-mcp-client'",
      '      config:',
      '        serverName: other',
      '        transport: streamable-http',
      '        url: https://other.example/mcp',
      '        headers:',
      '          Authorization: Bearer other_secret_token',
      '',
    ].join('\n')
    const env = await makeEnv(t, { patchText })
    await seedState(env, {
      defaultMode: 'auto',
      servers: { figma: { mode: 'auto', modeExplicit: true, triggers: ['figma'], acknowledged: false, updatedAt: 1 } },
    })
    const guard = createInEnv(env, { patchFilePaths: env.effectivePatchPaths })
    t.after(() => guard.dispose())
    await guard.ready
    const snap = guard.getSnapshot('s1')
    const figma = snap.servers.find(s => s.serverName === 'figma')
    const other = snap.servers.find(s => s.serverName === 'other')
    assert.equal(figma.hasStoredConfig, true)
    assert.ok(other)
    const stored = JSON.parse(await fs.readFile(path.join(env.dataDir, 'context-guard.json'), 'utf8'))
    assert.equal(stored.servers.figma.config.url, 'https://mcp.figma.com/mcp')
    assert.equal(stored.servers.figma.config.headers.Authorization, 'Bearer figma_block_only_token')
    assert.equal(stored.servers.other.config.headers.Authorization, 'Bearer other_secret_token')
    assert.equal(stored.servers.other.config.url, 'https://other.example/mcp')
  })

  it('16b. 受管块无 token 时不会借用其它 server 的 Authorization', async (t) => {
    const patchText = [
      '# dsh home patch layer',
      FIGMA_MARK_START,
      `# figma-token-expires: ${INITIAL_EXPIRES}`,
      '- insert: []',
      FIGMA_MARK_END,
      '- insert:',
      '    - id: mcp-other',
      "      name: '@deepseek-ai/dsh-mcp-client'",
      '      config:',
      '        serverName: other',
      '        transport: streamable-http',
      '        url: https://other.example/mcp',
      '        headers:',
      '          Authorization: Bearer other_secret_token',
      '',
    ].join('\n')
    const env = await makeEnv(t, { patchText })
    await seedState(env, {
      defaultMode: 'auto',
      servers: { figma: { mode: 'auto', modeExplicit: true, triggers: ['figma'], acknowledged: false, updatedAt: 1 } },
    })
    const guard = createInEnv(env, { patchFilePaths: env.effectivePatchPaths })
    t.after(() => guard.dispose())
    await guard.ready
    const figma = guard.getSnapshot('s1').servers.find(s => s.serverName === 'figma')
    assert.equal(figma.hasStoredConfig, false)
    assert.equal(figma.canManage, false)
    const stored = JSON.parse(await fs.readFile(path.join(env.dataDir, 'context-guard.json'), 'utf8'))
    assert.equal(stored.servers.figma?.config, undefined)
    assert.equal(stored.servers.other.config.headers.Authorization, 'Bearer other_secret_token')
  })

  it('17. setSettings 先校验全部字段：enabled:false + minTools:-1 失败后 enabled 不变', async (t) => {
    const env = await makeEnv(t, { patchText: renderStandardFigmaPatch() })
    const guard = createInEnv(env, { patchFilePaths: env.effectivePatchPaths })
    t.after(() => guard.dispose())
    await guard.ready
    assert.equal(guard.getSnapshot('s1').enabled, true)
    await assert.rejects(
      guard.applyAction({ action: 'setSettings', enabled: false, minTools: -1, sessionId: 's1' }),
      /minTools/,
    )
    assert.equal(guard.getSnapshot('s1').enabled, true)
    assert.equal(JSON.parse(await fs.readFile(path.join(env.dataDir, 'context-guard.json'), 'utf8')).enabled, true)
  })

  it('18. setMode keep 写 patch 失败时抛错，mode/managedInPatch 保持原样', async (t) => {
    const env = await makeEnv(t, { patchText: renderStandardFigmaPatch() })
    const guard = createInEnv(env, { patchFilePaths: env.effectivePatchPaths })
    t.after(() => guard.dispose())
    await guard.ready
    const before = figmaEntry(guard.getSnapshot('s1'))
    assert.equal(before.mode, 'auto')
    assert.equal(before.managedInPatch, true)
    const beforeText = await fs.readFile(env.patchFilePath, 'utf8')
    await fs.chmod(env.root, 0o555)
    try {
      await assert.rejects(
        guard.applyAction({ action: 'setMode', server: 'figma', mode: 'keep', sessionId: 's1' }),
        /写回 patch 失败/,
      )
    } finally {
      await fs.chmod(env.root, 0o755)
    }
    const after = figmaEntry(guard.getSnapshot('s1'))
    assert.equal(after.mode, 'auto')
    assert.equal(after.managedInPatch, true)
    assert.equal(await fs.readFile(env.patchFilePath, 'utf8'), beforeText)
  })

  it('19. setMode auto 写 patch 失败回滚 mode/managedInPatch 并抛错', async (t) => {
    const env = await makeEnv(t, { patchText: renderStandardFigmaPatch() })
    await seedState(env, {
      defaultMode: 'keep',
      servers: {
        figma: {
          mode: 'keep',
          modeExplicit: true,
          triggers: ['figma', 'figma.com'],
          acknowledged: true,
          updatedAt: 1,
          managedInPatch: false,
          config: makeFigmaConfig(),
        },
      },
    })
    const guard = createInEnv(env, { patchFilePaths: env.effectivePatchPaths })
    t.after(() => guard.dispose())
    await guard.ready
    assert.equal(figmaEntry(guard.getSnapshot('s1')).mode, 'keep')
    const beforeText = await fs.readFile(env.patchFilePath, 'utf8')
    await fs.chmod(env.root, 0o555)
    try {
      await assert.rejects(
        guard.applyAction({ action: 'setMode', server: 'figma', mode: 'auto', sessionId: 's1' }),
      )
    } finally {
      await fs.chmod(env.root, 0o755)
    }
    const after = figmaEntry(guard.getSnapshot('s1'))
    assert.equal(after.mode, 'keep')
    assert.equal(after.managedInPatch, false)
    assert.equal(await fs.readFile(env.patchFilePath, 'utf8'), beforeText)
  })

  it('20. auto→ask 先 restoreToPatch 并清 managedInPatch，loader entry 重新启用，状态自洽', async (t) => {
    const env = await makeEnv(t, { patchText: renderStandardFigmaPatch() })
    const guard = createInEnv(env, { patchFilePaths: env.effectivePatchPaths })
    t.after(() => guard.dispose())
    await guard.ready
    assert.equal(figmaEntry(guard.getSnapshot('s1')).managedInPatch, true)
    const askSnap = await guard.applyAction({ action: 'setMode', server: 'figma', mode: 'ask', sessionId: 's1' })
    const entry = figmaEntry(askSnap)
    assert.equal(entry.mode, 'ask')
    assert.equal(entry.managedInPatch, false)
    assert.equal(entry.restartRequired, false)
    assert.equal(patchHasServerInsert(await readParsedPatch(env.patchFilePath), 'figma'), true)
    assert.equal(env.loaderEntries.find(e => e.options.id === 'mcp-figma').disabled, false)
    assert.equal(entry.activeForSession, true)
  })

  it('21. sessionOverrides 在 disposed / 无 config / 挂载失败路径都会清理', async (t) => {
    const env = await makeEnv(t, { patchText: renderStandardFigmaPatch(), failMountServer: 'figma' })
    const guard = createInEnv(env, { patchFilePaths: env.effectivePatchPaths })
    t.after(() => guard.dispose())
    await guard.ready
    env.addAgent('s1', false)

    await assert.rejects(guard.ensureMounted('s1', 'ghost'), /没有可用于按需挂载的完整 config/)
    assert.equal(guard.getSnapshot('s1').servers.find(s => s.serverName === 'ghost')?.sessionOverride ?? false, false)

    await guard.applyAction({ action: 'enableForSession', server: 'figma', enabled: true, sessionId: 's1' })
    assert.equal(guard.getSnapshot('s1').servers.find(s => s.serverName === 'figma').sessionOverride, false)

    const p1 = guard.dispose()
    const p2 = guard.dispose()
    assert.equal(p1, p2)
    await p1
    await assert.rejects(guard.ensureMounted('s1', 'figma'), /已卸载/)
    assert.equal(guard.getSnapshot('s1').servers.find(s => s.serverName === 'figma').sessionOverride, false)
  })

  it('22. 外部 state 文件删除后 getSnapshot 回到默认 state；内容哈希变化才重载', async (t) => {
    const env = await makeEnv(t, { patchText: '- insert: []\n' })
    await seedState(env, {
      defaultMode: 'ask',
      servers: {
        jira: { mode: 'keep', modeExplicit: true, triggers: ['jira'], acknowledged: true, config: { serverName: 'jira', transport: 'streamable-http', url: 'https://jira.example/mcp' } },
      },
    })
    const guard = createInEnv(env, { patchFilePaths: env.effectivePatchPaths })
    t.after(() => guard.dispose())
    await guard.ready
    assert.equal(guard.getSnapshot('s1').defaultMode, 'ask')
    assert.equal(guard.getSnapshot('s1').servers.some(s => s.serverName === 'jira'), true)

    await fs.unlink(path.join(env.dataDir, 'context-guard.json'))
    const snap = guard.getSnapshot('s1')
    assert.equal(snap.defaultMode, 'auto')
    assert.equal(snap.servers.some(s => s.serverName === 'jira'), false)
  })

  it('23. loading 挂载超时：startupTimeoutMs 到点报错并 dispose handle', async (t) => {
    const patchText = renderStandardFigmaPatch().replace('toolCallTimeoutMs: 60000', 'toolCallTimeoutMs: 60000\n        startupTimeoutMs: 20')
    const env = await makeEnv(t, { patchText, mountDelayMs: 200 })
    const guard = createInEnv(env, { patchFilePaths: env.effectivePatchPaths })
    t.after(() => guard.dispose())
    await guard.ready
    env.addAgent('s1', false)
    await guard.applyAction({ action: 'enableForSession', server: 'figma', enabled: true, sessionId: 's1' })
    const entry = figmaEntry(guard.getSnapshot('s1'))
    assert.equal(entry.mountedStatus, 'error')
    assert.match(entry.mountError, /超时/)
    const rec = env.handles.find(h => h.sessionId === 's1' && h.serverName === 'figma')
    assert.equal(rec.handle.disposeCount, 1)
  })

  it('24. 自身写 patch 触发的 fs.watch 事件不会再次 reconcile', async (t) => {
    const env = await makeEnv(t, { patchText: renderStandardFigmaPatch() })
    const guard = createInEnv(env, { patchFilePaths: env.effectivePatchPaths, watch: true })
    t.after(() => guard.dispose())
    await guard.ready
    await new Promise(resolve => setTimeout(resolve, 150))
    const storePath = path.join(env.dataDir, 'context-guard.json')
    const mtime1 = (await fs.stat(storePath)).mtimeMs
    await new Promise(resolve => setTimeout(resolve, 900))
    const mtime2 = (await fs.stat(storePath)).mtimeMs
    assert.equal(mtime2, mtime1)
  })

  it('25. loader entry 不支持 update 时 keep 返回 restartRequired:true 并持久化', async (t) => {
    const env = await makeEnv(t, { patchText: renderStandardFigmaPatch() })
    const guard = createInEnv(env, { patchFilePaths: env.effectivePatchPaths })
    t.after(() => guard.dispose())
    await guard.ready
    const loaderEntry = env.loaderEntries.find(e => e.options.id === 'mcp-figma')
    delete loaderEntry.update
    const snap = await guard.applyAction({ action: 'setMode', server: 'figma', mode: 'keep', sessionId: 's1' })
    const entry = figmaEntry(snap)
    assert.equal(entry.mode, 'keep')
    assert.equal(entry.restartRequired, true)
    assert.equal(snap.restartRequired, true)
    assert.equal(loaderEntry.disabled, true)
    const stored = JSON.parse(await fs.readFile(path.join(env.dataDir, 'context-guard.json'), 'utf8'))
    assert.equal(stored.servers.figma.restartRequired, true)
  })

  it('26. extractBearerToken 只接受 Bearer：非 Bearer 头不生成 Bearer Basic 注释', async (t) => {
    const patchText = renderStandardFigmaPatch().replace(`Authorization: Bearer ${INITIAL_TOKEN}`, 'Authorization: Basic dXNlcjpwYXNz')
    const env = await makeEnv(t, { patchText })
    const guard = createInEnv(env, { patchFilePaths: env.effectivePatchPaths })
    t.after(() => guard.dispose())
    await guard.ready
    const text = await fs.readFile(env.patchFilePath, 'utf8')
    assert.equal(text.includes('Bearer Basic'), false)
    assert.equal(text.includes('Bearer dXNlcjpwYXNz'), false)
  })
})
