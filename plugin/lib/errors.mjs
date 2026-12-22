// lib/errors.mjs — 结构化错误辅助（零依赖）。

/**
 * 错误消息提取。
 * @param {unknown} error - 任意抛出值。
 * @returns {string} 可读消息。
 */
export function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 构造带稳定 code 的错误。
 * @param {string} code - 错误码。
 * @param {string} message - 错误消息。
 * @returns {Error & {code: string}} 错误。
 */
export function codedError(code, message) {
  return Object.assign(new Error(message), { code })
}

/**
 * 非法配置。
 * @param {string} message - 说明。
 * @returns {Error & {code: string}} BAD_CONFIG 错误。
 */
export function badConfig(message) {
  return codedError('BAD_CONFIG', `kt-rewind settings: ${message}`)
}

/**
 * 存储领域不可用。
 * @param {string} message - 说明。
 * @returns {Error & {code: string}} REGISTRY_UNAVAILABLE 错误。
 */
export function registryUnavailable(message) {
  return codedError('REGISTRY_UNAVAILABLE', message)
}
