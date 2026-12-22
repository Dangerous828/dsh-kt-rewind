// test/compat.test.mjs — 宿主版本声明与运行时兼容判定。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  HOST_VERSION_PACKAGE,
  SUPPORTED_DSH_VERSIONS,
  checkHostCompatibility,
  isSupportedDshVersion,
  readHostDshVersion,
} from '../lib/compat.mjs'

describe('lib/compat.mjs', () => {
  it('只声明实际验证过的 0.3.0-rc.4', () => {
    assert.deepEqual([...SUPPORTED_DSH_VERSIONS], ['0.3.0-rc.4'])
    assert.equal(HOST_VERSION_PACKAGE, '@deepseek-ai/dsh-session')
    assert.equal(isSupportedDshVersion('0.3.0-rc.4'), true)
    assert.equal(isSupportedDshVersion('0.3.0-rc.1'), false)
    assert.equal(isSupportedDshVersion('0.2.3'), false)
    assert.equal(isSupportedDshVersion(undefined), false)
    assert.equal(isSupportedDshVersion(0.3), false)
  })

  it('checkHostCompatibility：支持 / 不支持 / 未知 三种结果', () => {
    const ok = checkHostCompatibility('0.3.0-rc.4')
    assert.equal(ok.ok, true)
    assert.equal(ok.unknown, false)
    assert.match(ok.detail, /dsh-session@0\.3\.0-rc\.4/u)
    const denied = checkHostCompatibility('0.4.0')
    assert.equal(denied.ok, false)
    assert.equal(denied.unknown, false)
    assert.match(denied.detail, /不在已验证清单/u)
    assert.match(denied.detail, /停用/u)
    for (const value of [undefined, null, '']) {
      const unknown = checkHostCompatibility(value)
      assert.equal(unknown.ok, true)
      assert.equal(unknown.unknown, true)
      assert.match(unknown.detail, /未知/u)
    }
  })

  it('readHostDshVersion 在当前仓库解析到 0.3.0-rc.4；解析失败返回 undefined 不抛', () => {
    const version = readHostDshVersion()
    assert.equal(typeof version, 'string')
    assert.match(version, /^\d+\.\d+\.\d+/u)
    assert.equal(checkHostCompatibility(version).ok, true)
    assert.equal(readHostDshVersion('data:text/javascript,export const x = 1'), undefined)
  })
})
