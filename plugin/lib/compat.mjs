// lib/compat.mjs — 宿主兼容性声明与探测（Q24/Q30）。
//
// 只把实际验证过的 DSH 版本列入 SUPPORTED_DSH_VERSIONS：
// - 版本可读且不在清单：apply 期拒绝加载（warn 后停用），绝不带着未知差异去改会话；
// - 版本读不到（独立单测/裁剪环境）：返回 unknown，由服务/API 能力探测兜底；
// - `/kt-rewind selfcheck` 会显示这一项。

import { createRequire } from 'node:module'

/** 已验证的宿主版本（@deepseek-ai/dsh-session 的版本口径）。 */
export const SUPPORTED_DSH_VERSIONS = Object.freeze(['0.3.0-rc.4'])
/** 用于读取宿主版本的口径包。 */
export const HOST_VERSION_PACKAGE = '@deepseek-ai/dsh-session'

/**
 * 版本是否在已验证清单中。
 * @param {unknown} version - 版本字符串。
 * @returns {boolean} 是否支持。
 */
export function isSupportedDshVersion(version) {
  return typeof version === 'string' && SUPPORTED_DSH_VERSIONS.includes(version)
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
    detail: `dsh-session@${value} 不在已验证清单 [${SUPPORTED_DSH_VERSIONS.join(', ')}]；插件已停用，等待适配`,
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
