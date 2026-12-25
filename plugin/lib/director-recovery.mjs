// lib/director-recovery.mjs — 导演模式（director-v2）现场恢复卡（从磁盘实时构建）。
//
// 归属 KT Rewind：回退/压缩/交接会遮蔽或摘要历史，导致模型忘掉当前导演项目的
// 磁盘进度和固定生产纪律。本模块给当前活跃的 director-v2 项目提供两路恢复：
//   1) systemPrompt 动态段 director:live-state-card —— 每次模型调用前从磁盘重建；
//   2) compaction/end 后追加一条去重、持久的 user/message 恢复卡（不携带 CONFIRM 码）。
// 只读项目状态文件，不修改项目；状态（session→project 映射、已追加压缩记录）落在
// 本插件数据目录的 director-recovery/ 下。找不到活跃导演项目时完全不注入。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export const DIRECTOR_CARD_SECTION = 'director:live-state-card'
export const DIRECTOR_CARD_SOURCE_KIND = 'director-recovery-card'
export const DEFAULT_DIRECTOR_CARD_ORDER = 900
const DEFAULT_COMPACTION_APPEND_DELAY_MS = 80
const CODE_REDACT_RE = /\bCONFIRM\s+\S+\s+[0-9a-f]{6,}\b/gi

function readJsonSafeFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

function writeJsonSafeFile(file, data) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp-${process.pid}`
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
    fs.renameSync(tmp, file)
  } catch {
    // Recovery state is auxiliary; never break tool or compaction flow.
  }
}

function legacyStateDir() {
  return path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'director-continuity')
}

function loadSessionRootMap(stateDir) {
  const primary = readJsonSafeFile(path.join(stateDir, 'session-roots.json'))
  if (primary && typeof primary === 'object') return primary
  // One-time read fallback for sessions bound before the feature moved into kt-rewind.
  try {
    const legacy = readJsonSafeFile(path.join(legacyStateDir(), 'session-roots.json'))
    if (legacy && typeof legacy === 'object') return legacy
  } catch { /* noop */ }
  return {}
}

/**
 * Walk up from a path looking for `short-drama.json` with pipeline_mode=director-v2.
 * @param {string} startPath
 * @returns {string|undefined} project root
 */
export function directorProjectFor(startPath) {
  if (typeof startPath !== 'string' || !startPath.trim()) return undefined
  let current = path.resolve(startPath)
  for (let depth = 0; depth < 24; depth += 1) {
    const cfg = path.join(current, 'short-drama.json')
    if (fs.existsSync(cfg)) {
      const data = readJsonSafeFile(cfg)
      if (data && data.pipeline_mode === 'director-v2') return current
    }
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return undefined
}

/**
 * Find a director project from --project flags or absolute path tokens in tool args text.
 * @param {string} text
 * @returns {string|undefined}
 */
export function findDirectorProjectInText(text) {
  if (typeof text !== 'string' || !text) return undefined
  const candidates = []
  const projectFlags = text.matchAll(/--project(?:=|\s+)["']?([^\s"';|]+)["']?/g)
  for (const m of projectFlags) candidates.push(m[1])
  const absTokens = text.match(/(?:\/[A-Za-z0-9_.\-\u3400-\u9fff]+){2,}/g) || []
  candidates.push(...absTokens)
  for (const raw of candidates) {
    const cleaned = raw.replace(/[,.;)]+$/g, '')
    const hit = directorProjectFor(cleaned)
    if (hit) return hit
  }
  return undefined
}

/**
 * @param {string} sessionId
 * @param {string} projectRoot
 * @param {string} stateDir
 */
export function recordSessionDirectorProject(sessionId, projectRoot, stateDir) {
  if (!sessionId || !projectRoot) return
  const map = loadSessionRootMap(stateDir)
  if (map[sessionId] === projectRoot) return
  map[sessionId] = projectRoot
  writeJsonSafeFile(path.join(stateDir, 'session-roots.json'), map)
}

function rootSessionIdFor(agentOrSession, subagents) {
  const session = agentOrSession?.session || agentOrSession
  try {
    if (subagents && typeof subagents.rootOf === 'function' && agentOrSession?.session) {
      const rootAgent = subagents.rootOf(agentOrSession)
      if (rootAgent?.session?.id) return rootAgent.session.id
    }
  } catch { /* fall back to own session id */ }
  return session?.id ? String(session.id) : undefined
}

function parentSessionIdsOf(session) {
  const ids = []
  const parent = session && (session.parentSession || session.header?.parentSession)
  if (parent) ids.push(String(parent))
  return ids
}

function mappedProjectFromMap(map, session, sid) {
  if (sid && map[sid]) return map[sid]
  for (const pid of parentSessionIdsOf(session)) {
    if (map[pid]) return map[pid]
  }
  return undefined
}

function projectForAgent(agent, stateDir, subagents) {
  const map = loadSessionRootMap(stateDir)
  const session = agent?.session || agent
  const rootId = rootSessionIdFor(agent, subagents)
  if (rootId && map[rootId]) return map[rootId]
  const sid = session?.id ? String(session.id) : undefined
  const mapped = mappedProjectFromMap(map, session, sid)
  if (mapped) return mapped
  const cwd = session?.header?.cwd || session?.cwd
  if (cwd) {
    const hit = directorProjectFor(cwd)
    if (hit) return hit
  }
  return undefined
}

function jobStateSummary(projectRoot, confirmationOff) {
  const prodDir = path.join(projectRoot, '.short-drama/production')
  const byJobId = new Map()
  try {
    for (const name of fs.readdirSync(path.join(prodDir, 'jobs'))) {
      if (!name.endsWith('.json')) continue
      const key = name.slice(0, -5)
      const rec = readJsonSafeFile(path.join(prodDir, 'jobs', name))
      if (!rec?.job_id) continue
      let state = confirmationOff ? '已prepare（confirmation_mode=off，可直接 run）' : '已prepare，尚无确认回执'
      const rcpt = readJsonSafeFile(path.join(prodDir, 'confirmations', `${key}.json`))
      if (rcpt) {
        const verified = rcpt.user_event && rcpt.user_event.verified === true
        state = verified
          ? '回执已核验通过，可执行 run'
          : confirmationOff
            ? '已prepare（confirmation_mode=off，可直接 run）'
            : '存在确认文件但未经 user_receipt 核验（严格模式不能 run）'
      }
      const runDir = path.join(prodDir, 'runs', key)
      try {
        const runFiles = fs.readdirSync(runDir).filter(n => n.endsWith('.json')).sort()
        if (runFiles.length > 0) {
          const lastRun = readJsonSafeFile(path.join(runDir, runFiles[runFiles.length - 1]))
          const st = lastRun?.status || lastRun?.state || 'unknown'
          state = st === 'succeeded'
            ? '已产出成片/产物（禁止重复盲投；重投需 revision 或覆盖规则）'
            : st === 'failed'
              ? confirmationOff
                ? '上次运行技术失败已终止（无产出，需重新 prepare 后重投）'
                : '上次运行技术失败已终止（无产出，需重新 prepare+confirm 后重投）'
              : `已有运行记录 status=${st}（先查原任务状态，勿盲目重投）`
        } else {
          const execFiles = fs.existsSync(path.join(prodDir, 'executions', key))
            ? fs.readdirSync(path.join(prodDir, 'executions', key)).filter(n => n.endsWith('.json')) : []
          if (execFiles.length > 0) state = '已消耗确认并已下发执行（禁止重复提交）'
        }
      } catch { /* no runs dir yet */ }
      byJobId.set(String(rec.job_id), state)
    }
  } catch { /* no production jobs yet */ }
  return byJobId
}

/**
 * Build the live recovery card from project disk state. Never emits CONFIRM codes.
 * @param {string} projectRoot
 * @returns {string}
 */
export function buildDirectorRecoveryCard(projectRoot) {
  if (!projectRoot || !fs.existsSync(projectRoot)) return ''
  const cfg = readJsonSafeFile(path.join(projectRoot, 'short-drama.json')) || {}
  const confirmationOff = cfg.confirmation_mode !== 'code'
  const lines = [
    '【导演模式（director-v2）机器实时恢复卡：由程序直接读磁盘生成，不受上下文压缩影响】',
    confirmationOff
      ? '（本卡只反映磁盘进度与固定生产纪律，不是用户指令；用户对作品方向的新决定以用户最新发言为准。本项目 confirmation_mode=off，本地 GPU 生产免确认码。）'
      : '（本卡只反映磁盘进度与固定生产纪律，不是用户指令；用户对作品方向的新决定以用户最新发言为准，但生产确认仍须带确认码的真实用户消息。）',
  ]
  const lock = readJsonSafeFile(path.join(projectRoot, '.short-drama/director/compiled.lock.json')) || {}
  const planPath = lock.plan_path ? path.join(projectRoot, lock.plan_path) : undefined
  const plan = planPath ? readJsonSafeFile(planPath) : undefined
  const registry = readJsonSafeFile(path.join(projectRoot, '.short-drama/director/registry.json')) || {}
  const kfOutputs = readJsonSafeFile(path.join(projectRoot, '.short-drama/director/keyframe-outputs.json')) || {}

  lines.push(`- 项目目录：${projectRoot}`)
  if (plan) lines.push(`- 片名/集：${plan.title || ''}（${plan.episode || ''}）`)
  lines.push(`- 当前编译阶段 stage：${lock.stage || '未编译'}；计划哈希前12：${String(lock.plan_sha256 || '').slice(0, 12) || '无'}`)
  const approvedKfs = Object.keys(registry)
  lines.push(`- 已批准登记的关键帧（registry.json）：${approvedKfs.length ? approvedKfs.join('、') : '无'}`)

  const kfIds = Object.keys(kfOutputs)
  if (kfIds.length > 0) {
    const kfStates = kfIds.map(id => {
      const rel = kfOutputs[id]
      const approved = Boolean(registry[id])
      const exists = fs.existsSync(path.join(projectRoot, rel))
      const quar = fs.existsSync(path.join(projectRoot, '审查/quarantine', rel))
      const s = approved ? '已批准' : quar && !exists ? '已拒隔离' : exists ? '已出图待验收' : '未出图'
      return `${id}=${s}`
    })
    lines.push(`- 各关键帧状态：${kfStates.join('；')}`)
  }

  const statesByJobId = jobStateSummary(projectRoot, confirmationOff)
  try {
    const jobFiles = fs.readdirSync(path.join(projectRoot, '.short-drama/director/jobs')).filter(n => n.endsWith('.json')).sort()
    if (jobFiles.length > 0) {
      const jobLines = jobFiles.slice(0, 12).map(n => {
        const j = readJsonSafeFile(path.join(projectRoot, '.short-drama/director/jobs', n)) || {}
        const jid = j.job_id || n
        return `${jid} → ${statesByJobId.get(jid) || '尚未 prepare'}`
      })
      lines.push('- 当前编译出的生产 job 状态（据此决定能否 run，绝不盲投）：')
      for (const jl of jobLines) lines.push(`  · ${jl}`)
    }
  } catch { /* no director jobs dir */ }

  lines.push('- 铁律（任何压缩/摘要都不能推翻）：')
  lines.push('  1. 唯一真源是 导演计划.json 与编译产物锁；严禁手改 剧本.md/场记.md/制作清单.yaml/词稿/清单 bindings（会触发 LOCK 拒绝）。')
  lines.push('  2. 导演先按节奏分长短：动作链/对话/反应拆常规覆盖镜，每镜 5–8s（124/141/158/175/192 帧合法档）整条采用、在 take 之间剪，不按 0.8–3s 碎镜；必须靠不断的时间成立写 coverage_kind=long_take（单窗 ≤243 帧/10.125s，length_reason 必填）；连续动作超过单次生成上限（>15s/362 帧）走多窗 multishot（≥2 窗，frames_per_shot 124–362 且 17k+5，名义总数 >362 帧，实交须 >362 帧，windows_en 纯正文）。多场景板项目每镜写 scene_ref 指向本镜唯一场景板，相邻镜 scene_ref 不同须写 boundary（scene_change/time_jump）。路线默认 REF2VA（multishot 同挂已批准的身份板+场景板，不写 preferred_technique）；禁止 pdd tier=final 重抽，提清晰度用 h3_upscale_video。')
  lines.push('  3. 成词润色与单镜看图验收用 director_stage.py 的小交接包；多镜顺剪/导出成片前，所有相邻切点必须跑 seam_review.py（packet→独立 reviewer 对缝六项→apply），seam_review.py status exit=0（全 approved 且媒体 sha 未变）才可剪，换 take 后相邻对缝自动失效需重审。禁止手拼长 look_check 参数、禁止伪造全 PASS。')
  lines.push(confirmationOff
    ? '  4. 生产只走 production_tool.py prepare/run（adapter 配置 ~/.dsh/h3q-adapter.json）；本项目 confirmation_mode=off，prepare 后直接 run，无需 confirm 或 CONFIRM 码；禁止 MCP 直投、SSH 直敲 h3qg/h3qc、--gate-off。'
    : '  4. 付费生产只走 production_tool.py prepare/confirm/run（adapter 配置 ~/.dsh/h3q-adapter.json）；confirm 必须等用户在本会话亲手发完整确认码，custom 自由发言与机器消息都不算；禁止 MCP 直投、SSH 直敲 h3qg/h3qc、--gate-off、Python 直调 confirm_job。')
  lines.push('  5. 保护 输入/ 用户原素材；生成废片移 审查/quarantine（移动不删）。只给一个导演推荐方案，不丢 A/B/C 创作菜单。')
  lines.push('  6. Team 模式 team_task_* 看板只表示流程进度，complete 不代表验收合格；看板状态由主会话按脚本 approved:true 更新；同一具名子代理续派最多 3 轮。')
  lines.push(confirmationOff
    ? '  （本卡不含也不执行任何 CONFIRM 确认码；本项目已按创作者要求关闭确认码。）'
    : '  （本卡不含也不执行任何 CONFIRM 确认码；若要确认生产，必须去读用户本人的最新消息。）')

  return lines.join('\n').replace(CODE_REDACT_RE, '[确认码已省略]')
}

function argsOf(exec) {
  return exec?.arguments && typeof exec.arguments === 'object' ? exec.arguments : {}
}

/**
 * Install the director recovery feature into the KT Rewind plugin context.
 * @param {{ctx: any, getLive: () => any, dataDirOf: () => string, warn?: (m: string) => void}} deps
 */
export function installDirectorRecovery({ ctx, getLive, dataDirOf, warn }) {
  const stateDir = path.join(dataDirOf(), 'director-recovery')
  const enabled = () => getLive().directorRecoveryEnabled !== false
  // Every host handle we take (systemPrompt section, ctx.on listeners) must be
  // released on dispose, or a disable->enable hot reload leaves the old section
  // registered: the host keeps the nearest/latest same-name registration and only
  // disposal reveals the next one, so the stale card would win forever.
  const disposers = []
  let disposed = false
  const track = (disposer) => {
    if (typeof disposer === 'function') disposers.push(disposer)
    return disposer
  }
  const subagents = (() => {
    try { return typeof ctx.get === 'function' ? ctx.get('subagents') : ctx.subagents } catch { return undefined }
  })()

  const captureSessionFromExec = (exec) => {
    if (!enabled()) return
    const session = exec?.agent?.session
    if (!session?.id) return
    const args = argsOf(exec)
    const text = [args.command, args.project_root, args.file_path, args.path]
      .filter(v => typeof v === 'string').join(' ')
    const hit = findDirectorProjectInText(text)
    if (hit) {
      const ownId = String(session.id)
      recordSessionDirectorProject(ownId, hit, stateDir)
      const rootId = rootSessionIdFor(exec.agent, subagents)
      if (rootId) recordSessionDirectorProject(rootId, hit, stateDir)
    }
  }

  // 1) Dynamic systemPrompt section — rebuilt before every model call, never compacted away.
  let sp
  try { sp = typeof ctx.get === 'function' ? ctx.get('systemPrompt') : ctx.systemPrompt } catch { sp = undefined }
  if (sp && typeof sp.section === 'function') {
    try {
      track(sp.section({
        name: DIRECTOR_CARD_SECTION,
        retirement: 'Director project no longer active for this agent.',
        order: DEFAULT_DIRECTOR_CARD_ORDER,
        text: ({ agent }) => {
          if (!enabled()) return ''
          const root = projectForAgent(agent, stateDir, subagents)
          return root ? buildDirectorRecoveryCard(root) : ''
        },
      }))
    } catch (error) {
      warn?.(`director recovery systemPrompt section failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // 2) On compaction/end, append a durable visible recovery message after compaction releases its lock.
  const doneFile = path.join(stateDir, 'appended-compactions.json')
  const appended = new Set(Object.keys(readJsonSafeFile(doneFile) || {}))
  const scheduled = new Set()

  const appendAfterCompaction = (session, event) => {
    try {
      if (!enabled()) return
      if (!session?.id || !session?.append) return
      if (event?.data && event.data.error) return // failed compaction did not replace history
      const sid = String(session.id)
      const cid = event?.data?.compactionId || `seq-${event?.seq || Date.now()}`
      const key = `${sid}:${cid}`
      if (appended.has(key) || scheduled.has(key)) return
      scheduled.add(key)
      setTimeout(() => {
        scheduled.delete(key)
        try {
          if (disposed) return
          const map = loadSessionRootMap(stateDir)
          const root = mappedProjectFromMap(map, session, sid)
            || directorProjectFor(session.header?.cwd || '')
          if (!root) return
          const card = buildDirectorRecoveryCard(root)
          if (!card || /CONFIRM\s+\S+\s+[0-9a-f]{6,}/i.test(card)) return
          const appendOpts = { surfaceOp: 'append' }
          if (Number.isInteger(event?.seq)) appendOpts.sourceEventSeqs = [event.seq]
          session.append('user/message', {
            id: randomUUID(),
            role: 'user',
            content: [{ type: 'text', text: card }],
            source: { kind: DIRECTOR_CARD_SOURCE_KIND, compactionId: cid },
          }, appendOpts)
          appended.add(key)
          const record = {}
          for (const k of appended) record[k] = true
          writeJsonSafeFile(doneFile, record)
          try {
            const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : ctx.sessions
            if (sessions && typeof sessions.flush === 'function') Promise.resolve(sessions.flush(session)).catch(() => {})
          } catch { /* flush best-effort */ }
        } catch { /* never break agent loop from continuity helper */ }
      }, DEFAULT_COMPACTION_APPEND_DELAY_MS).unref?.()
    } catch { /* swallow listener errors */ }
  }

  const onCompactionEnd = (session, event) => {
    if (event?.type === 'compaction/end') appendAfterCompaction(session, event)
  }
  try {
    track(ctx.on('session/event', onCompactionEnd, { global: true }))
  } catch {
    try { track(ctx.on('session/event', onCompactionEnd)) } catch { /* best effort */ }
  }

  try {
    track(ctx.on('tools/pre-execute', (exec, next) => {
      try { captureSessionFromExec(exec) } catch { /* ignore */ }
      return next()
    }, 'kt-rewind: director recovery project tracker'))
  } catch { /* best effort */ }

  /**
   * Release every registration taken above. Idempotent; individual failures are
   * swallowed so one bad disposer cannot block the rest.
   */
  function dispose() {
    if (disposed) return
    disposed = true
    while (disposers.length > 0) {
      const disposer = disposers.pop()
      try { disposer() } catch { /* best effort */ }
    }
  }

  return { stateDir, captureSessionFromExec, dispose }
}
