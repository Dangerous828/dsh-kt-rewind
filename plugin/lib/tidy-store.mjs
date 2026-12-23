// lib/tidy-store.mjs — 对话整理的落盘层：状态、审计、回收站与目录统计。
//
// 目录布局（<dataDir> 默认 ~/.dsh/kt-rewind）：
//   <dataDir>/tidy/state.json        策略状态（全局 + 工作区覆盖 + 保护标记）
//   <dataDir>/tidy/audit.jsonl       审计记录（追加 JSONL）
//   <dataDir>/trash/<trashId>/manifest.json
//   <dataDir>/trash/<trashId>/session/   原会话目录（整目录移入）
//
// 所有路径先 resolve 再校验是否在根内；符号链接一律拒绝（不跟随）。

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { codedError, messageOf } from './errors.mjs'
import { normalizeTidyState } from './tidy.mjs'

const MAX_AUDIT_BYTES = 2 * 1024 * 1024

/** @param {string} dataDir @returns {string} 整理数据根目录。 */
export function tidyRoot(dataDir) {
  return path.join(dataDir, 'tidy')
}

/** @param {string} dataDir @returns {string} 状态文件路径。 */
export function tidyStatePath(dataDir) {
  return path.join(tidyRoot(dataDir), 'state.json')
}

/** @param {string} dataDir @returns {string} 审计文件路径。 */
export function tidyAuditPath(dataDir) {
  return path.join(tidyRoot(dataDir), 'audit.jsonl')
}

/** @param {string} dataDir @returns {string} 回收站根目录。 */
export function trashRoot(dataDir) {
  return path.join(dataDir, 'trash')
}

/**
 * 严格校验一个相对安全标识（trashId 等）。
 * @param {unknown} value - 标识。
 * @param {string} label - 错误前缀。
 * @returns {string} 标识。
 */
export function assertTidyId(value, label = 'id') {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._-]+$/u.test(value) || value === '.' || value === '..') {
    throw codedError('TIDY_BAD_ID', `非法的 ${label}：${String(value)}`)
  }
  return value
}

/**
 * candidate 是否严格位于 root 之内（root 自身不算）。
 * @param {string} root - 根目录。
 * @param {string} candidate - 候选路径。
 * @returns {boolean} 是否在根内。
 */
export function isStrictlyInside(root, candidate) {
  const base = path.resolve(root)
  const target = path.resolve(candidate)
  const rel = path.relative(base, target)
  return rel !== '' && !rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel)
}

/**
 * 从会话 JSONL 产物路径推导 sessions 根目录（`<root>/<project>/<session>/<file>`）。
 * @param {string} artifactPath - `location.path`。
 * @returns {string} 会话根目录。
 */
export function sessionsRootFromArtifactPath(artifactPath) {
  const resolved = path.resolve(String(artifactPath))
  return path.dirname(path.dirname(path.dirname(resolved)))
}

/**
 * 原子写 JSON 文件。
 * @param {string} target - 目标文件。
 * @param {unknown} value - JSON 值。
 * @returns {Promise<void>} 完成。
 */
async function writeJsonAtomic(target, value) {
  await fs.mkdir(path.dirname(target), { recursive: true })
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
  await fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await fs.rename(tmp, target)
}

/**
 * 读取整理状态；文件不存在时返回默认状态（不落盘）。
 * @param {string} dataDir - 数据目录。
 * @param {import('./tidy.mjs').TidyPolicy} defaults - 全局默认策略。
 * @returns {Promise<any>} 归一化状态。
 */
export async function loadTidyState(dataDir, defaults) {
  let text
  try {
    text = await fs.readFile(tidyStatePath(dataDir), 'utf8')
  } catch (error) {
    if (/** @type {{code?: string}} */ (error).code === 'ENOENT') return normalizeTidyState({}, defaults)
    throw error
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw codedError('TIDY_STATE_CORRUPT', `整理状态文件损坏：${tidyStatePath(dataDir)}（${messageOf(error)}）`)
  }
  try {
    return normalizeTidyState(parsed, defaults)
  } catch (error) {
    throw codedError('TIDY_STATE_CORRUPT', `整理状态非法：${messageOf(error)}`)
  }
}

/**
 * 保存整理状态（原子写）。
 * @param {string} dataDir - 数据目录。
 * @param {any} state - 归一化状态。
 * @returns {Promise<void>} 完成。
 */
export async function saveTidyState(dataDir, state) {
  await writeJsonAtomic(tidyStatePath(dataDir), state)
}

/**
 * 追加一条审计记录。
 * @param {string} dataDir - 数据目录。
 * @param {Record<string, any>} record - 记录（自动补 at）。
 * @returns {Promise<void>} 完成。
 */
export async function appendTidyAudit(dataDir, record) {
  await fs.mkdir(tidyRoot(dataDir), { recursive: true })
  const entry = { at: Date.now(), ...record }
  const auditPath = tidyAuditPath(dataDir)
  // 审计长期增长：超过阈值时轮转到 audit.jsonl.1，主文件保持有界。
  try {
    const stat = await fs.stat(auditPath)
    if (stat.size > MAX_AUDIT_BYTES) {
      const rotated = `${auditPath}.1`
      await fs.rm(rotated, { force: true }).catch(() => {})
      await fs.rename(auditPath, rotated)
    }
  } catch {
    // 文件不存在或轮转失败：继续追加
  }
  await fs.appendFile(auditPath, `${JSON.stringify(entry)}\n`, 'utf8')
}

/**
 * 读取最近审计记录（最新在前）。
 * @param {string} dataDir - 数据目录。
 * @param {number} [limit] - 条数上限。
 * @returns {Promise<any[]>} 记录。
 */
export async function readTidyAudit(dataDir, limit = 30) {
  let text
  try {
    text = await fs.readFile(tidyAuditPath(dataDir), 'utf8')
  } catch (error) {
    if (/** @type {{code?: string}} */ (error).code === 'ENOENT') return []
    throw error
  }
  const rows = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    try {
      const parsed = JSON.parse(line)
      if (parsed !== null && typeof parsed === 'object') rows.push(parsed)
    } catch {
      // 坏行跳过（审计是只追加，不能因为一行坏掉阻塞读取）
    }
  }
  return rows.slice(-Math.max(0, limit)).reverse()
}

/**
 * 递归统计目录（不跟随符号链接），返回总字节、文件数与最新 mtime。
 * @param {string} dir - 目录。
 * @returns {Promise<{bytes: number, fileCount: number, lastActivity: number}>} 统计。
 */
export async function directoryStats(dir) {
  let bytes = 0
  let fileCount = 0
  let lastActivity = 0
  const pending = [path.resolve(dir)]
  while (pending.length > 0) {
    const current = pending.pop()
    let entries
    try {
      entries = await fs.readdir(current, { withFileTypes: true })
    } catch (error) {
      if (/** @type {{code?: string}} */ (error).code === 'ENOENT') continue
      throw error
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) { pending.push(full); continue }
      if (!entry.isFile()) continue
      try {
        const stat = await fs.lstat(full)
        bytes += stat.size
        fileCount += 1
        if (stat.mtimeMs > lastActivity) lastActivity = stat.mtimeMs
      } catch {
        // 并发消失的文件忽略
      }
    }
  }
  return { bytes, fileCount, lastActivity }
}

/**
 * 读取并校验一个回收站条目的 manifest。
 * @param {string} dataDir - 数据目录。
 * @param {string} trashId - 条目 id。
 * @returns {Promise<any>} manifest。
 */
export async function readTrashManifest(dataDir, trashId) {
  assertTidyId(trashId, 'trashId')
  const entryDir = path.join(trashRoot(dataDir), trashId)
  let text
  try {
    text = await fs.readFile(path.join(entryDir, 'manifest.json'), 'utf8')
  } catch (error) {
    if (/** @type {{code?: string}} */ (error).code === 'ENOENT') {
      throw codedError('TRASH_NOT_FOUND', `回收站条目不存在：${trashId}`)
    }
    throw error
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw codedError('TRASH_MANIFEST_INVALID', `回收站清单损坏：${trashId}（${messageOf(error)}）`)
  }
  if (parsed === null || typeof parsed !== 'object'
    || parsed.version !== 1
    || typeof parsed.id !== 'string' || parsed.id !== trashId
    || typeof parsed.sessionId !== 'string' || parsed.sessionId === ''
    || typeof parsed.originalPath !== 'string' || parsed.originalPath === ''
    || typeof parsed.trashedAt !== 'number' || !Number.isFinite(parsed.trashedAt)) {
    throw codedError('TRASH_MANIFEST_INVALID', `回收站清单字段非法：${trashId}`)
  }
  return parsed
}

/**
 * 列出回收站条目（按 trashedAt 降序）；坏清单跳过。
 * @param {string} dataDir - 数据目录。
 * @returns {Promise<any[]>} 条目。
 */
export async function listTrashEntries(dataDir) {
  let entries
  try {
    entries = await fs.readdir(trashRoot(dataDir), { withFileTypes: true })
  } catch (error) {
    if (/** @type {{code?: string}} */ (error).code === 'ENOENT') return []
    throw error
  }
  const list = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    try {
      const manifest = await readTrashManifest(dataDir, entry.name)
      let damaged = false
      try {
        const sessionStat = await fs.lstat(path.join(trashRoot(dataDir), entry.name, 'session'))
        damaged = sessionStat.isSymbolicLink() || !sessionStat.isDirectory()
      } catch {
        damaged = true
      }
      list.push(damaged ? { ...manifest, damaged: true } : manifest)
    } catch {
      // 损坏/不完整条目不出现在列表；恢复与清理时同样拒绝
    }
  }
  list.sort((a, b) => b.trashedAt - a.trashedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  return list
}

/**
 * 整目录移动（EXDEV 时回退 copy + rm）。
 * @param {string} from - 源。
 * @param {string} to - 目标（必须不存在）。
 * @returns {Promise<void>} 完成。
 */
async function moveDirectory(from, to) {
  try {
    await fs.rename(from, to)
    return
  } catch (error) {
    if (/** @type {{code?: string}} */ (error).code !== 'EXDEV') throw error
  }
  try {
    await fs.cp(from, to, { recursive: true, dereference: false, errorOnExist: true, force: false })
  } catch (error) {
    // 跨设备拷贝中途失败：清掉不完整的 to，源目录保持不动
    await fs.rm(to, { recursive: true, force: true }).catch(() => {})
    throw error
  }
  try {
    await fs.rm(from, { recursive: true, force: true })
  } catch (error) {
    await fs.rm(to, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}

/**
 * 把会话目录移入回收站，写 manifest。
 * @param {string} dataDir - 数据目录。
 * @param {{ sessionDir: string, sessionsRoot: string, sessionId: string, workspaceId?: string, title?: string, cwd?: string, now?: number, writeManifest?: (target: string, value: unknown) => Promise<void> }} input - 输入。
 * @returns {Promise<any>} manifest。
 */
export async function moveSessionToTrash(dataDir, input) {
  if (typeof input.sessionId !== 'string' || input.sessionId === '') throw codedError('TIDY_BAD_ID', 'sessionId 必须是非空字符串')
  const sessionsRoot = path.resolve(input.sessionsRoot)
  const sessionDir = path.resolve(input.sessionDir)
  if (!isStrictlyInside(sessionsRoot, sessionDir)) {
    throw codedError('TRASH_PATH_INVALID', `会话目录不在会话根内：${sessionDir}`)
  }
  const stat = await fs.lstat(sessionDir)
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw codedError('TRASH_PATH_INVALID', `会话目录不是普通目录：${sessionDir}`)
  }
  const stats = await directoryStats(sessionDir)
  const trashId = randomUUID()
  const entryDir = path.join(trashRoot(dataDir), trashId)
  const target = path.join(entryDir, 'session')
  const manifestPath = path.join(entryDir, 'manifest.json')
  const tmpManifestPath = `${manifestPath}.tmp-${process.pid}-${Date.now()}`
  const trashedAt = Number.isFinite(input.now) ? input.now : Date.now()
  const manifest = {
    version: 1,
    id: trashId,
    sessionId: input.sessionId,
    originalPath: sessionDir,
    projectDir: path.basename(path.dirname(sessionDir)),
    sessionDirName: path.basename(sessionDir),
    workspaceId: typeof input.workspaceId === 'string' ? input.workspaceId : undefined,
    title: typeof input.title === 'string' ? input.title : '',
    cwd: typeof input.cwd === 'string' ? input.cwd : undefined,
    bytes: stats.bytes,
    fileCount: stats.fileCount,
    trashedAt,
  }
  const writeManifest = typeof input.writeManifest === 'function' ? input.writeManifest : writeJsonAtomic
  await fs.mkdir(entryDir, { recursive: true })
  let moved = false
  try {
    // 先写临时 manifest，再搬目录，最后原子改名；任一步失败都回滚，保证原会话可恢复。
    await writeManifest(tmpManifestPath, manifest)
    await moveDirectory(sessionDir, target)
    moved = true
    await fs.rename(tmpManifestPath, manifestPath)
  } catch (error) {
    let rollbackOk = true
    if (moved) {
      try {
        await moveDirectory(target, sessionDir)
      } catch {
        rollbackOk = false
      }
    }
    if (rollbackOk) await fs.rm(entryDir, { recursive: true, force: true }).catch(() => {})
    throw error
  }
  return manifest
}

/**
 * 恢复回收站条目到原路径。
 * @param {string} dataDir - 数据目录。
 * @param {string} trashId - 条目 id。
 * @param {{ sessionsRoot: string, moveDirectory?: (from: string, to: string) => Promise<void>, removeEntryDir?: (dir: string) => Promise<void> }} options - 会话根（校验原路径）；moveDirectory/removeEntryDir 可注入测试。
 * @returns {Promise<any>} manifest（清理失败时带 damaged/cleanupError）。
 */
export async function restoreTrashEntry(dataDir, trashId, options) {
  const manifest = await readTrashManifest(dataDir, trashId)
  const sessionsRoot = path.resolve(options.sessionsRoot)
  const original = path.resolve(manifest.originalPath)
  if (!isStrictlyInside(sessionsRoot, original)) {
    throw codedError('TRASH_PATH_INVALID', `回收站清单原路径不在会话根内：${original}`)
  }
  const entryDir = path.resolve(trashRoot(dataDir), trashId)
  if (!isStrictlyInside(trashRoot(dataDir), entryDir)) {
    throw codedError('TRASH_PATH_INVALID', `回收站条目路径非法：${trashId}`)
  }
  const entryStat = await fs.lstat(entryDir)
  if (entryStat.isSymbolicLink() || !entryStat.isDirectory()) {
    throw codedError('TRASH_PATH_INVALID', `回收站条目不是普通目录：${trashId}`)
  }
  const moved = path.join(entryDir, 'session')
  const movedStat = await fs.lstat(moved)
  if (movedStat.isSymbolicLink() || !movedStat.isDirectory()) {
    throw codedError('TRASH_ENTRY_INVALID', `回收站条目缺少 session 目录：${trashId}`)
  }
  try {
    await fs.lstat(original)
    throw codedError('TRASH_TARGET_EXISTS', `原位置已存在同名会话：${original}`)
  } catch (error) {
    if (/** @type {{code?: string}} */ (error).code !== 'ENOENT') throw error
  }
  await fs.mkdir(path.dirname(original), { recursive: true })
  const move = typeof options?.moveDirectory === 'function' ? options.moveDirectory : moveDirectory
  try {
    await move(moved, original)
  } catch (error) {
    // 跨设备 cp 中途失败可能留下不完整的 sessionDir；原位置原本不存在，直接清理
    await fs.rm(original, { recursive: true, force: true }).catch(() => {})
    throw error
  }
  const removeEntryDir = typeof options?.removeEntryDir === 'function'
    ? options.removeEntryDir
    : dir => fs.rm(dir, { recursive: true, force: true })
  try {
    await removeEntryDir(entryDir)
  } catch (error) {
    return { ...manifest, damaged: true, cleanupError: messageOf(error) }
  }
  return manifest
}

/**
 * 物理清理单个回收站条目。
 * @param {string} dataDir - 数据目录。
 * @param {string} trashId - 条目 id。
 * @returns {Promise<any>} 被删条目的 manifest。
 */
export async function purgeTrashEntry(dataDir, trashId) {
  const manifest = await readTrashManifest(dataDir, trashId)
  const root = path.resolve(trashRoot(dataDir))
  const entryDir = path.resolve(root, trashId)
  if (!isStrictlyInside(root, entryDir)) throw codedError('TRASH_PATH_INVALID', `回收站条目路径非法：${trashId}`)
  const stat = await fs.lstat(entryDir)
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw codedError('TRASH_PATH_INVALID', `回收站条目不是普通目录：${trashId}`)
  await fs.rm(entryDir, { recursive: true, force: true })
  return manifest
}

/**
 * 当前用户主目录（测试注入用）。
 * @returns {string} 主目录。
 */
export function homeDir() {
  return os.homedir()
}
