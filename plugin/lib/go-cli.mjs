// lib/go-cli.mjs — 可选调用 Go CLI（kt-rewind-vacuum）做批量扫描与回收站清理。
//
// 优先顺序：config.goCliPath > 环境变量 KT_REWIND_VACUUM_BIN > <dataDir>/bin/kt-rewind-vacuum。
// 找不到/执行失败时返回 { ok: false, error }，由调用方决定是否用 JS 兜底。

import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { messageOf } from './errors.mjs'

const execFileAsync = promisify(execFile)
const MAX_BUFFER = 32 * 1024 * 1024
const TRASH_ID_PATTERN = /^[A-Za-z0-9_-]+$/u

function errorDetail(error) {
  const stderr = typeof error?.stderr === 'string' ? error.stderr.trim() : ''
  return stderr !== '' ? stderr : messageOf(error)
}

function expandHome(value, homedir) {
  if (value === '~') return homedir
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(homedir, value.slice(2))
  return value
}

/**
 * 解析 Go CLI 路径（存在且可执行才返回）。
 * @param {{ configured?: string, env?: Record<string, string | undefined>, dataDir: string, homedir?: string }} input - 输入。
 * @returns {Promise<{ path: string, source: string } | undefined>} 解析结果。
 */
export async function resolveGoCliPath(input) {
  const homedir = input.homedir ?? os.homedir()
  const env = input.env ?? process.env
  const candidates = []
  if (typeof input.configured === 'string' && input.configured.trim() !== '') {
    candidates.push({ raw: path.resolve(expandHome(input.configured.trim(), homedir)), source: 'config' })
  }
  if (typeof env?.KT_REWIND_VACUUM_BIN === 'string' && env.KT_REWIND_VACUUM_BIN.trim() !== '') {
    candidates.push({ raw: path.resolve(expandHome(env.KT_REWIND_VACUUM_BIN.trim(), homedir)), source: 'env' })
  }
  if (typeof input.dataDir === 'string' && input.dataDir !== '') {
    candidates.push({ raw: path.join(path.resolve(input.dataDir), 'bin', 'kt-rewind-vacuum'), source: 'dataDir' })
  }
  for (const candidate of candidates) {
    try {
      const stat = await fs.stat(candidate.raw)
      if (!stat.isFile()) continue
      await fs.access(candidate.raw, fs.constants.X_OK)
      return { path: candidate.raw, source: candidate.source }
    } catch {
      // try next
    }
  }
  return undefined
}

/**
 * 调 Go `tidy-scan` 测量 sessions 根下所有会话目录。
 * @param {string} cliPath - 二进制路径。
 * @param {string} sessionsRoot - 会话根。
 * @param {{ timeoutMs?: number, execFileImpl?: typeof execFileAsync }} [options] - 选项（测试可注入）。
 * @returns {Promise<{ ok: true, result: { root: string, count: number, totalBytes: number, sessions: Array<{ dir: string, bytes: number, fileCount: number, lastActivityMs: number }> } } | { ok: false, error: string }>} 结果。
 */
export async function runTidyScanGo(cliPath, sessionsRoot, options = {}) {
  const run = options.execFileImpl ?? execFileAsync
  try {
    const { stdout } = await run(cliPath, ['tidy-scan', String(sessionsRoot), '--json'], {
      timeout: options.timeoutMs ?? 30_000,
      maxBuffer: MAX_BUFFER,
      encoding: 'utf8',
    })
    const parsed = JSON.parse(stdout)
    if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.sessions)) {
      return { ok: false, error: 'go tidy-scan 输出格式非法（缺少 sessions 数组）' }
    }
    const sessions = []
    for (const item of parsed.sessions) {
      if (item === null || typeof item !== 'object' || typeof item.dir !== 'string') continue
      sessions.push({
        dir: item.dir,
        bytes: Number.isFinite(item.bytes) ? item.bytes : 0,
        fileCount: Number.isFinite(item.fileCount) ? item.fileCount : 0,
        lastActivityMs: Number.isFinite(item.lastActivityMs) ? item.lastActivityMs : 0,
      })
    }
    return { ok: true, result: { root: String(parsed.root ?? sessionsRoot), count: sessions.length, totalBytes: sessions.reduce((sum, item) => sum + item.bytes, 0), sessions } }
  } catch (error) {
    return { ok: false, error: `go tidy-scan 失败：${errorDetail(error)}` }
  }
}

/**
 * 调 Go `tidy-purge-trash` 物理清理回收站条目。
 * @param {string} cliPath - 二进制路径。
 * @param {string} trashDir - 回收站根。
 * @param {{ olderThanDays?: number, trashIds?: string[], dryRun?: boolean }} selector - 选择器。
 * @param {{ timeoutMs?: number, execFileImpl?: typeof execFileAsync }} [options] - 选项。
 * @returns {Promise<{ ok: true, result: any } | { ok: false, error: string }>} 结果。
 */
export async function runTidyPurgeTrashGo(cliPath, trashDir, selector, options = {}) {
  const run = options.execFileImpl ?? execFileAsync
  const args = ['tidy-purge-trash', '--trash-dir', String(trashDir)]
  if (selector?.olderThanDays !== undefined && selector?.olderThanDays !== null) {
    if (!Number.isInteger(selector.olderThanDays) || selector.olderThanDays < 0) {
      return { ok: false, error: 'go tidy-purge-trash olderThanDays 必须是 >=0 的整数' }
    }
    args.push('--older-than-days', String(selector.olderThanDays))
  } else if (Array.isArray(selector?.trashIds) && selector.trashIds.length > 0) {
    const invalid = selector.trashIds.find(id => typeof id !== 'string' || !TRASH_ID_PATTERN.test(id))
    if (invalid !== undefined) {
      return { ok: false, error: `go tidy-purge-trash trashIds 含非法 id：${String(invalid)}` }
    }
    args.push('--trash-id', selector.trashIds.join(','))
  } else {
    return { ok: false, error: 'go tidy-purge-trash 需要 olderThanDays 或 trashIds' }
  }
  if (selector?.dryRun === true) args.push('--dry-run')
  args.push('--json')
  try {
    const { stdout } = await run(cliPath, args, {
      timeout: options.timeoutMs ?? 60_000,
      maxBuffer: MAX_BUFFER,
      encoding: 'utf8',
    })
    const parsed = JSON.parse(stdout)
    if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.purged)) {
      return { ok: false, error: 'go tidy-purge-trash 输出格式非法' }
    }
    return { ok: true, result: parsed }
  } catch (error) {
    return { ok: false, error: `go tidy-purge-trash 失败：${errorDetail(error)}` }
  }
}
