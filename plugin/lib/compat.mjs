// lib/compat.mjs — 宿主兼容性声明与探测（Q24/Q30）。
//
// 只把实际验证过的 DSH 版本列入 SUPPORTED_DSH_VERSIONS：
// - 版本可读且不在清单：apply 期拒绝加载（warn 后停用），绝不带着未知差异去改会话；
// - 版本读不到（独立单测/裁剪环境）：返回 unknown，由服务/API 能力探测兜底；
// - `/kt-rewind selfcheck` 会显示这一项。

import { createRequire } from 'node:module'

/** 已验证的宿主版本基线（@deepseek-ai/dsh-session 的版本口径）。 */
export const SUPPORTED_DSH_VERSIONS = Object.freeze(['0.3.0-rc.4'])
/** 支持的宿主版本区间（与 package.json peerDependencies / engines.dsh 同源）。 */
export const SUPPORTED_DSH_RANGE = '>=0.3.0-0 <0.4.0-0'
/** 用于读取宿主版本的口径包。 */
export const HOST_VERSION_PACKAGE = '@deepseek-ai/dsh-session'

/**
 * 版本是否在已验证清单中。
 * @param {unknown} version - 版本字符串。
 * @returns {boolean} 是否支持。
 */
export function isSupportedDshVersion(version) {
  return typeof version === 'string' && satisfiesRange(version, SUPPORTED_DSH_RANGE)
}

/**
 * 解析 semver 字符串为可比较结构（只支持数字三段 + 可选 prerelease）。
 * @param {string} text - 版本字符串。
 * @returns {{core: number[], pre: string[]} | null} 解析结果。
 */
function parseSemver(text) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u.exec(text)
  if (match === null) return null
  return { core: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] === undefined ? [] : match[4].split('.') }
}

/**
 * 比较两个已解析版本。
 * @param {{core: number[], pre: string[]}} a - 版本 A。
 * @param {{core: number[], pre: string[]}} b - 版本 B。
 * @returns {number} 负数 / 0 / 正数。
 */
function compareParsed(a, b) {
  for (let index = 0; index < 3; index += 1) {
    if (a.core[index] !== b.core[index]) return a.core[index] - b.core[index]
  }
  if (a.pre.length === 0 && b.pre.length === 0) return 0
  if (a.pre.length === 0) return 1
  if (b.pre.length === 0) return -1
  const length = Math.max(a.pre.length, b.pre.length)
  for (let index = 0; index < length; index += 1) {
    const left = a.pre[index]
    const right = b.pre[index]
    if (left === undefined) return -1
    if (right === undefined) return 1
    if (left === right) continue
    const leftNum = /^\d+$/u.test(left)
    const rightNum = /^\d+$/u.test(right)
    if (leftNum && rightNum) return Number(left) - Number(right)
    if (leftNum) return -1
    if (rightNum) return 1
    return left < right ? -1 : 1
  }
  return 0
}

/**
 * 判断版本是否满足简单的空格分隔比较符区间（>=、>、<=、<、=）。
 * @param {string} version - 版本字符串。
 * @param {string} range - 区间表达式。
 * @returns {boolean} 是否满足。
 */
export function satisfiesRange(version, range) {
  const parsed = parseSemver(version.trim())
  if (parsed === null) return false
  const comparators = range.trim().split(/\s+/u).filter(Boolean)
  if (comparators.length === 0) return false
  for (const comparator of comparators) {
    const match = /^(>=|<=|>|<|=)?(.+)$/u.exec(comparator)
    const target = parseSemver(match[2])
    if (target === null) return false
    const diff = compareParsed(parsed, target)
    const op = match[1] ?? '='
    if (op === '>=' && diff < 0) return false
    if (op === '>' && diff <= 0) return false
    if (op === '<=' && diff > 0) return false
    if (op === '<' && diff >= 0) return false
    if (op === '=' && diff !== 0) return false
  }
  return true
}

/**
 * 兼容性判定。
 * @param {unknown} version - 读到的宿主版本；undefined 表示读不到。
 * @returns {{ ok: boolean, unknown: boolean, version?: string, detail: string }} 判定。
 */
export function checkHostCompatibility(version) {
  if (version === undefined || version === null || version === '') {
    return { ok: true, unknown: true, detail: '宿主版本未知（未解析到版本包，按能力探测继续）' }
  }
  const value = String(version)
  if (isSupportedDshVersion(value)) {
    return { ok: true, unknown: false, version: value, detail: `dsh-session@${value}` }
  }
  return {
    ok: false,
    unknown: false,
    version: value,
    detail: `dsh-session@${value} 不在支持区间 [${SUPPORTED_DSH_RANGE}]；插件已停用，等待适配`,
  }
}

/**
 * 读取宿主版本（读不到返回 undefined，不抛）。
 * @param {string} [fromUrl] - 解析起点（测试可注入）。
 * @returns {string | undefined} 版本。
 */
export function readHostDshVersion(fromUrl = import.meta.url) {
  try {
    const require = createRequire(fromUrl)
    const info = require(`${HOST_VERSION_PACKAGE}/package.json`)
    return typeof info?.version === 'string' ? info.version : undefined
  } catch {
    return undefined
  }
}
