// lib/archive.mjs — 回退归档存储：压缩 blob（.json.zst）+ 同目录 JSON 索引。
//
// 目录布局（默认 dataDir = ~/.dsh/kt-rewind，可用 config.dataDir / KT_REWIND_HOME /
// DSH_HOME 覆盖以便测试隔离）：
//   <dataDir>/archive/index.json                     归档索引（全局）
//   <dataDir>/archive/<sessionId>/<id>.json.zst      压缩归档 blob（zstd 压缩 JSON）
//
// 归档元数据：
//   {id, sessionId, checkpointShort, startSeq, endSeq, affected, markerSeq,
//    createdAt, file, bytes, undone, undoneAt?, restoredSeqs?}

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { codedError, messageOf } from './errors.mjs'
import { archivePrunePlan } from './checkpoints.mjs'

/**
 * 解析插件数据目录。
 * 优先级：config.dataDir（非空）> 环境变量 KT_REWIND_HOME > $DSH_HOME/kt-rewind >
 * ~/.dsh/kt-rewind。
 * @param {string | undefined} configDataDir - 配置的 dataDir。
 * @param {Record<string, string | undefined>} [env] - 环境变量（测试注入）。
 * @param {string} [homedir] - 用户主目录（测试注入）。
 * @returns {string} 绝对路径。
 */
export function resolveDataDir(configDataDir, env = process.env, homedir = os.homedir()) {
  const configured = typeof configDataDir === 'string' ? configDataDir.trim() : ''
  if (configured !== '') return path.resolve(expandHome(configured, homedir))
  const own = typeof env?.KT_REWIND_HOME === 'string' ? env.KT_REWIND_HOME.trim() : ''
  if (own !== '') return path.resolve(expandHome(own, homedir))
  const dshHome = typeof env?.DSH_HOME === 'string' ? env.DSH_HOME.trim() : ''
  const base = dshHome !== '' ? path.resolve(expandHome(dshHome, homedir)) : path.join(homedir, '.dsh')
  return path.join(base, 'kt-rewind')
}

/**
 * 展开 ~/ 前缀。
 * @param {string} value - 路径。
 * @param {string} homedir - 主目录。
 * @returns {string} 展开后的路径。
 */
function expandHome(value, homedir) {
  if (value === '~') return homedir
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(homedir, value.slice(2))
  return value
}

/**
 * 把标识符净化为单个安全路径段（防路径穿越）。
 * @param {unknown} value - 标识符。
 * @returns {string} 安全路径段。
 */
export function sanitizeSegment(value) {
  const text = String(value ?? '').replace(/[^A-Za-z0-9._-]/gu, '_')
  if (text === '' || text === '.' || text === '..') return '_'
  return text
}

/** @param {string} dataDir @returns {string} 归档根目录。 */
export function archiveRoot(dataDir) {
  return path.join(dataDir, 'archive')
}

/** @param {string} dataDir @returns {string} 索引文件路径。 */
export function archiveIndexPath(dataDir) {
  return path.join(archiveRoot(dataDir), 'index.json')
}

/**
 * 归档 blob 绝对路径。
 * @param {string} dataDir - 数据目录。
 * @param {string} sessionId - 会话 id。
 * @param {string} id - 归档 id。
 * @returns {string} 绝对路径。
 */
export function archiveFilePath(dataDir, sessionId, id) {
  return path.join(archiveRoot(dataDir), sanitizeSegment(sessionId), `${sanitizeSegment(id)}.json.zst`)
}

/**
 * 读取归档索引；不存在返回空索引。
 * @param {string} dataDir - 数据目录。
 * @returns {Promise<{version: number, entries: Array<Record<string, any>>}>} 索引。
 */
export async function readArchiveIndex(dataDir) {
  try {
    const text = await fs.readFile(archiveIndexPath(dataDir), 'utf8')
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      throw codedError('ARCHIVE_INDEX_CORRUPT', `归档索引 JSON 解析失败：${archiveIndexPath(dataDir)}（${messageOf(error)}）`)
    }
    if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.entries)) {
      throw codedError('ARCHIVE_INDEX_CORRUPT', `归档索引格式非法：${archiveIndexPath(dataDir)}`)
    }
    return { version: typeof parsed.version === 'number' ? parsed.version : 1, entries: parsed.entries }
  } catch (error) {
    if (/** @type {{code?: string}} */ (error).code === 'ENOENT') return { version: 1, entries: [] }
    throw error
  }
}

/**
 * 原子写入归档索引。
 * @param {string} dataDir - 数据目录。
 * @param {{version: number, entries: Array<Record<string, any>>}} index - 索引。
 * @returns {Promise<void>} 完成。
 */
export async function writeArchiveIndex(dataDir, index) {
  const root = archiveRoot(dataDir)
  await fs.mkdir(root, { recursive: true })
  const target = archiveIndexPath(dataDir)
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
  await fs.writeFile(tmp, `${JSON.stringify({ version: 1, entries: index.entries }, null, 2)}\n`, 'utf8')
  await fs.rename(tmp, target)
}

/**
 * 索引锁文件路径。
 * @param {string} dataDir - 数据目录。
 * @returns {string} 锁文件路径。
 */
export function archiveLockPath(dataDir) {
  return `${archiveIndexPath(dataDir)}.lock`
}

/**
 * 在跨进程索引锁内执行 fn。锁文件用 fs.open('wx') 独占创建；
 * 超时抛 ARCHIVE_LOCK_TIMEOUT，陈旧锁（mtime 超过 staleMs）会被清理后重试。
 * @template T
 * @param {string} dataDir - 数据目录。
 * @param {() => Promise<T>} fn - 临界区回调。
 * @param {{timeoutMs?: number, staleMs?: number, pollMs?: number}} [options] - 锁参数。
 * @returns {Promise<T>} fn 返回值。
 */
export async function withArchiveLock(dataDir, fn, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 5000
  const staleMs = Number.isFinite(options.staleMs) ? options.staleMs : 30000
  const pollMs = Number.isFinite(options.pollMs) ? options.pollMs : 10
  const lockPath = archiveLockPath(dataDir)
  await fs.mkdir(path.dirname(lockPath), { recursive: true })
  const deadline = Date.now() + timeoutMs
  const token = `${process.pid} ${Date.now()} ${Math.random().toString(36).slice(2)}\n`
  let handle
  for (;;) {
    try {
      handle = await fs.open(lockPath, 'wx')
      try {
        await handle.writeFile(token, 'utf8')
      } catch (writeError) {
        await handle.close().catch(() => {})
        await fs.rm(lockPath, { force: true }).catch(() => {})
        throw writeError
      }
      break
    } catch (error) {
      if (/** @type {{code?: string}} */ (error).code !== 'EEXIST') throw error
      try {
        const stat = await fs.stat(lockPath)
        if (Date.now() - stat.mtimeMs > staleMs) {
          // 用 rename 原子接管陈旧锁，避免两个等待者同时 rm 后互删对方新建的锁。
          const stalePath = `${lockPath}.stale-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
          await fs.rename(lockPath, stalePath)
          await fs.rm(stalePath, { force: true }).catch(() => {})
          continue
        }
      } catch (statError) {
        if (/** @type {{code?: string}} */ (statError).code === 'ENOENT') continue
        if (/** @type {{code?: string}} */ (statError).code === 'EPERM' || /** @type {{code?: string}} */ (statError).code === 'EACCES') {
          // Windows 上 rename 可能因目标被占用失败，退回普通删除重试。
          await fs.rm(lockPath, { force: true }).catch(() => {})
          continue
        }
        throw statError
      }
      if (Date.now() >= deadline) {
        throw codedError('ARCHIVE_LOCK_TIMEOUT', `等待归档索引锁超时（${lockPath}）`)
      }
      await new Promise(resolve => setTimeout(resolve, pollMs))
    }
  }
  try {
    return await fn()
  } finally {
    await handle.close().catch(() => {})
    try {
      // 只删除仍属于本次持锁者的锁文件：若锁已被判 stale 接管，不要误删新持有者的锁。
      const current = await fs.readFile(lockPath, 'utf8')
      if (current === token) await fs.rm(lockPath, { force: true })
    } catch { /* 锁已被接管或不存在 */ }
  }
}

/**
 * 写入压缩归档 blob（原子落盘）。
 * @param {string} dataDir - 数据目录。
 * @param {{id: string, sessionId: string, startSeq: number, endSeq: number, checkpointShort?: number, createdAt: number, events: unknown[]}} input - 归档内容。
 * @returns {Promise<{file: string, bytes: number}>} 相对 archiveRoot 的路径与压缩字节数。
 */
export async function writeArchiveBlob(dataDir, input) {
  const root = archiveRoot(dataDir)
  const absolute = archiveFilePath(dataDir, input.sessionId, input.id)
  await fs.mkdir(path.dirname(absolute), { recursive: true })
  const payload = {
    version: 1,
    id: input.id,
    sessionId: input.sessionId,
    startSeq: input.startSeq,
    endSeq: input.endSeq,
    checkpointShort: input.checkpointShort,
    createdAt: input.createdAt,
    events: input.events,
  }
  const compressed = zstdCompressSync(Buffer.from(JSON.stringify(payload), 'utf8'))
  const tmp = `${absolute}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`
  await fs.writeFile(tmp, compressed)
  await fs.rename(tmp, absolute)
  return { file: path.relative(root, absolute).split(path.sep).join('/'), bytes: compressed.length }
}

/**
 * 读取并解压归档 blob。
 * @param {string} dataDir - 数据目录。
 * @param {{file: string}} entry - 归档索引条目。
 * @returns {Promise<{version: number, id: string, sessionId: string, startSeq: number, endSeq: number, events: unknown[]}>} 归档内容。
 */
export async function readArchiveBlob(dataDir, entry) {
  const root = path.resolve(archiveRoot(dataDir))
  const absolute = path.resolve(root, String(entry.file ?? ''))
  if (absolute !== root && !absolute.startsWith(`${root}${path.sep}`)) {
    throw codedError('ARCHIVE_PATH_INVALID', `归档路径越界：${String(entry.file)}`)
  }
  let compressed
  try {
    compressed = await fs.readFile(absolute)
  } catch (error) {
    if (/** @type {{code?: string}} */ (error).code === 'ENOENT') {
      throw codedError('ARCHIVE_MISSING', `归档文件不存在：${entry.file}`)
    }
    throw error
  }
  let parsed
  try {
    parsed = JSON.parse(zstdDecompressSync(compressed).toString('utf8'))
  } catch (error) {
    throw codedError('ARCHIVE_CORRUPT', `归档解压/解析失败：${messageOf(error)}`)
  }
  if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.events)) {
    throw codedError('ARCHIVE_CORRUPT', `归档内容格式非法：${entry.file}`)
  }
  return parsed
}

/**
 * 追加一条归档索引记录。
 * @param {string} dataDir - 数据目录。
 * @param {Record<string, any>} entry - 归档条目。
 * @returns {Promise<void>} 完成。
 */
export async function appendArchiveEntry(dataDir, entry) {
  return withArchiveLock(dataDir, async () => {
    const index = await readArchiveIndex(dataDir)
    index.entries.push(entry)
    await writeArchiveIndex(dataDir, index)
  })
}

/**
 * 更新一条归档索引记录。
 * @param {string} dataDir - 数据目录。
 * @param {string} id - 归档 id。
 * @param {Record<string, any>} patch - 字段补丁。
 * @returns {Promise<Record<string, any> | undefined>} 更新后的条目。
 */
export async function updateArchiveEntry(dataDir, id, patch) {
  return withArchiveLock(dataDir, async () => {
    const index = await readArchiveIndex(dataDir)
    let updated
    index.entries = index.entries.map((entry) => {
      if (entry.id !== id) return entry
      updated = { ...entry, ...patch }
      return updated
    })
    if (updated !== undefined) await writeArchiveIndex(dataDir, index)
    return updated
  })
}

/**
 * 删除归档 blob 文件（忽略缺失）。
 * @param {string} dataDir - 数据目录。
 * @param {string} file - 相对 archiveRoot 的路径。
 * @returns {Promise<void>} 完成。
 */
export async function removeArchiveFile(dataDir, file) {
  const root = path.resolve(archiveRoot(dataDir))
  const absolute = path.resolve(root, String(file ?? ''))
  if (absolute !== root && !absolute.startsWith(`${root}${path.sep}`)) return
  await fs.rm(absolute, { force: true })
}

/**
 * 按谓词删除归档条目与对应文件。
 * @param {string} dataDir - 数据目录。
 * @param {(entry: Record<string, any>) => boolean} predicate - 命中即删除。
 * @returns {Promise<Array<Record<string, any>>>} 被删除的条目。
 */
export async function removeArchiveEntries(dataDir, predicate) {
  return withArchiveLock(dataDir, async () => {
    const index = await readArchiveIndex(dataDir)
    const removed = []
    const kept = []
    for (const entry of index.entries) {
      if (predicate(entry)) removed.push(entry)
      else kept.push(entry)
    }
    if (removed.length === 0) return []
    for (const entry of removed) await removeArchiveFile(dataDir, entry.file)
    index.entries = kept
    await writeArchiveIndex(dataDir, index)
    return removed
  })
}

/**
 * 清空某会话（或全部）归档。
 * @param {string} dataDir - 数据目录。
 * @param {string} [sessionId] - 省略表示清空全部会话。
 * @returns {Promise<number>} 清除的条目数。
 */
export async function clearArchives(dataDir, sessionId) {
  const removed = await removeArchiveEntries(dataDir, entry => sessionId === undefined || entry.sessionId === sessionId)
  return removed.length
}

/**
 * 按条数/总字节上限清理最旧归档。
 * @param {string} dataDir - 数据目录。
 * @param {{maxArchives: number, maxArchiveBytes: number}} limits - 上限。
 * @returns {Promise<{removedIds: string[], kept: number}>} 清理结果。
 */
export async function enforceArchiveLimits(dataDir, limits) {
  return withArchiveLock(dataDir, async () => {
    const index = await readArchiveIndex(dataDir)
    if (index.entries.length === 0) return { removedIds: [], kept: 0 }
    const plan = archivePrunePlan(index.entries, limits)
    if (plan.removeIds.length === 0) return { removedIds: [], kept: index.entries.length }
    const removeSet = new Set(plan.removeIds)
    const removed = []
    const kept = []
    for (const entry of index.entries) {
      if (removeSet.has(entry.id)) removed.push(entry)
      else kept.push(entry)
    }
    for (const entry of removed) await removeArchiveFile(dataDir, entry.file)
    await writeArchiveIndex(dataDir, { version: 1, entries: kept })
    return { removedIds: removed.map(entry => entry.id), kept: kept.length }
  })
}

/**
 * 列出某会话的归档条目（按创建时间升序）。
 * @param {string} dataDir - 数据目录。
 * @param {string} sessionId - 会话 id。
 * @returns {Promise<Array<Record<string, any>>>} 归档条目。
 */
export async function listSessionArchives(dataDir, sessionId) {
  const index = await readArchiveIndex(dataDir)
  return index.entries
    .filter(entry => entry.sessionId === sessionId)
    .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}
