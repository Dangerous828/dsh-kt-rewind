// test/settings-schema.test.mjs — 'kt-rewind' 最小配置 schema 与 resolveConfig。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Config, resolveConfig } from '../index.mjs'
import {
  ktRewindLegacySettingsSchema,
  ktRewindSettingsNamespace,
  ktRewindSettingsSchema,
  validateKtRewindSettings,
} from '../lib/settings-schema.mjs'
import { REWIND_INVOCATIONS, handoffResultSchema } from '../lib/wire.mjs'

function plain(value) {
  if (Array.isArray(value)) return value.map(plain)
  if (value !== null && typeof value === 'object') {
    if (typeof value.get === 'function') return plain(value.get())
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, plain(child)]))
  }
  return value
}

describe('ktRewindSettingsNamespace', () => {
  it('命名空间为 kt-rewind', () => {
    assert.equal(ktRewindSettingsNamespace(), 'kt-rewind')
    assert.match(ktRewindSettingsNamespace(), /^[a-z][a-z0-9-]*$/u)
  })
})

describe('Config schema（最小 settings）', () => {
  it('导出的 Config 就是 schema；可调用且 volatile 字段可解包', () => {
    assert.equal(Config, ktRewindSettingsSchema)
    assert.equal(typeof ktRewindSettingsSchema, 'function')
    const value = ktRewindSettingsSchema({})
    assert.equal(typeof value.enabled.get, 'function')
    assert.equal(value.enabled.get(), true)
    assert.equal(value.confirmVia.get(), 'auto')
    assert.equal(value.maxArchives.get(), 20)
    assert.equal(value.maxArchiveBytes.get(), 200 * 1024 * 1024)
    assert.equal(value.dataDir.get(), '')
    assert.equal(value.handoffEnabled.get(), true)
    assert.equal(value.handoffMaxBytes.get(), 16384)
    assert.equal(value.handoffAutoOpen.get(), true)
    assert.equal(value.handoffPrebuild.get(), false)
    assert.equal(value.handoffDialogPrebuild.get(), false)
    assert.equal(value.squadModeEnabled.get(), true)
    assert.equal(value.directorRecoveryEnabled.get(), true)
    assert.equal(value.tidyArchiveAfterDays.get(), 30)
    assert.equal(value.tidyDeleteAfterDays.get(), 30)
    assert.equal(value.tidyTrashRetentionDays.get(), 7)
    assert.equal(value.tidyAutoArchive.get(), true)
    assert.equal(value.tidyAutoDelete.get(), false)
    assert.equal(value.tidyCheckIntervalMinutes.get(), 60)
    assert.equal(value.goCliPath.get(), '')
  })

  it('schema 默认值与 resolveConfig 默认值一致', () => {
    const schemaValue = plain(ktRewindSettingsSchema({}))
    const entryValue = resolveConfig({})
    assert.deepEqual(Object.keys(schemaValue).sort(), Object.keys(entryValue).sort())
    for (const key of Object.keys(entryValue)) assert.deepEqual(schemaValue[key], entryValue[key], key)
  })

  it('resolveConfig 接受 volatile 形态配置并补齐默认', () => {
    const resolved = resolveConfig(ktRewindSettingsSchema({ confirmVia: 'userQuestions', maxArchives: 3, dataDir: '/tmp/x' }))
    assert.equal(resolved.confirmVia, 'userQuestions')
    assert.equal(resolved.maxArchives, 3)
    assert.equal(resolved.dataDir, '/tmp/x')
    assert.equal(resolved.maxArchiveBytes, 200 * 1024 * 1024)
  })

  it('非法配置响亮失败；enabled:false 直接返回', () => {
    assert.throws(() => resolveConfig({ confirmVia: 'nope' }), /confirmVia/u)
    assert.throws(() => resolveConfig({ maxArchives: 0 }), /maxArchives/u)
    assert.throws(() => resolveConfig({ maxArchives: 1.5 }), /maxArchives/u)
    assert.throws(() => resolveConfig({ maxArchiveBytes: 10 }), /maxArchiveBytes/u)
    assert.throws(() => resolveConfig({ maxArchiveBytes: 1024.5 }), /maxArchiveBytes/u)
    assert.throws(() => resolveConfig({ maxArchiveBytes: 3 * 1024 * 1024 * 1024 }), /maxArchiveBytes/u)
    assert.throws(() => validateKtRewindSettings({ ...plain(ktRewindSettingsSchema({})), maxArchiveBytes: 1024.5 }), /maxArchiveBytes/u)
    assert.throws(() => validateKtRewindSettings({ ...plain(ktRewindSettingsSchema({})), maxArchiveBytes: 3 * 1024 * 1024 * 1024 }), /maxArchiveBytes/u)
    assert.throws(() => resolveConfig({ dataDir: 42 }), /dataDir/u)
    assert.throws(() => resolveConfig({ handoffEnabled: 'yes' }), /handoffEnabled/u)
    assert.throws(() => resolveConfig({ handoffMaxBytes: 10 }), /handoffMaxBytes/u)
    assert.throws(() => resolveConfig({ handoffAutoOpen: 1 }), /handoffAutoOpen/u)
    assert.throws(() => resolveConfig({ tidyArchiveAfterDays: 0 }), /tidyArchiveAfterDays/u)
    assert.throws(() => resolveConfig({ tidyDeleteAfterDays: 2.5 }), /tidyDeleteAfterDays/u)
    assert.throws(() => resolveConfig({ tidyTrashRetentionDays: 99999 }), /tidyTrashRetentionDays/u)
    assert.throws(() => resolveConfig({ tidyAutoArchive: 'yes' }), /tidyAutoArchive/u)
    assert.throws(() => resolveConfig({ tidyAutoDelete: 'no' }), /tidyAutoDelete/u)
    assert.throws(() => resolveConfig({ tidyCheckIntervalMinutes: 0 }), /tidyCheckIntervalMinutes/u)
    assert.throws(() => resolveConfig({ goCliPath: 42 }), /goCliPath/u)
    assert.equal(resolveConfig({ enabled: false }).enabled, false)
    assert.equal(resolveConfig({ handoffEnabled: false, tidyAutoDelete: true }).handoffEnabled, false)
    assert.equal(resolveConfig({ squadModeEnabled: false }).squadModeEnabled, false)
    assert.throws(() => resolveConfig({ squadModeEnabled: 'yes' }), /squadModeEnabled/u)
    assert.equal(resolveConfig({ directorRecoveryEnabled: false }).directorRecoveryEnabled, false)
    assert.throws(() => resolveConfig({ directorRecoveryEnabled: 'yes' }), /directorRecoveryEnabled/u)
  })

  it('工具裁剪与压缩预算配置：默认值、volatile 解包与范围校验', () => {
    const d = resolveConfig({})
    assert.equal(d.autoPruneToolResults, true)
    assert.equal(d.toolPruneKeepRecent, 100)
    assert.equal(d.compactKeepTokens, 20000)
    assert.equal(d.compactRuleBudgetTokens, 16000)
    assert.equal(d.compactSummaryBatchTokens, 80000)
    assert.equal(d.precompactBackground, true)
    assert.equal(d.handoffPrebuild, false)
    assert.equal(d.handoffDialogPrebuild, false)
    assert.equal(d.toolPruneKeepTokens, 15000)
    assert.equal(d.toolPruneMinPruneTokens, 8000)
    const v = resolveConfig(ktRewindSettingsSchema({
      autoPruneToolResults: false, toolPruneKeepRecent: 40,
      compactKeepTokens: 25000, precompactBackground: false,
    }))
    assert.equal(v.autoPruneToolResults, false)
    assert.equal(v.toolPruneKeepRecent, 40)
    assert.equal(v.compactKeepTokens, 25000)
    assert.equal(v.precompactBackground, false)
    assert.throws(() => resolveConfig({ autoPruneToolResults: 'yes' }), /autoPruneToolResults/u)
    assert.throws(() => resolveConfig({ toolPruneKeepRecent: 0 }), /toolPruneKeepRecent/u)
    assert.throws(() => resolveConfig({ toolPruneKeepRecent: 501 }), /toolPruneKeepRecent/u)
    assert.throws(() => resolveConfig({ toolPruneKeepRecent: 10.5 }), /toolPruneKeepRecent/u)
    assert.throws(() => resolveConfig({ precompactBackground: 'yes' }), /precompactBackground/u)
    assert.throws(() => resolveConfig({ handoffPrebuild: 'yes' }), /handoffPrebuild/u)
    assert.throws(() => resolveConfig({ handoffDialogPrebuild: 'yes' }), /handoffDialogPrebuild/u)
    assert.equal(resolveConfig({ handoffDialogPrebuild: true }).handoffDialogPrebuild, true)
    assert.equal(resolveConfig({ handoffPrebuild: false }).handoffPrebuild, false)
    assert.throws(() => resolveConfig({ compactKeepTokens: 10 }), /compactKeepTokens/u)
    assert.throws(() => resolveConfig({ compactRuleBudgetTokens: 1.5 }), /compactRuleBudgetTokens/u)
    assert.throws(() => resolveConfig({ compactSummaryBatchTokens: 100 }), /compactSummaryBatchTokens/u)
    assert.throws(() => resolveConfig({ toolPruneKeepTokens: 1 }), /toolPruneKeepTokens/u)
    assert.throws(() => resolveConfig({ toolPruneMinPruneTokens: 500000 }), /toolPruneMinPruneTokens/u)
  })

  it('validateKtRewindSettings 与 legacy 副本形状一致', () => {
    assert.doesNotThrow(() => validateKtRewindSettings(plain(ktRewindSettingsSchema({}))))
    assert.throws(() => validateKtRewindSettings({ enabled: true, confirmVia: 'x', maxArchives: 1, maxArchiveBytes: 1024, dataDir: '' }), /confirmVia/u)
    assert.equal(typeof ktRewindLegacySettingsSchema, 'function')
    assert.deepEqual(plain(ktRewindLegacySettingsSchema({})), plain(ktRewindSettingsSchema({})))
  })
})

describe('wire 交接结果 schema（strict codec 不得剥掉 defer 字段）', () => {
  it('handoffResultSchema 解析后保留 deferredPrompt / draftText', () => {
    const parsed = handoffResultSchema.parse({
      ok: true,
      sessionId: 's1',
      title: 'T',
      deferredPrompt: true,
      draftText: '底稿正文',
    })
    assert.equal(parsed.deferredPrompt, true)
    assert.equal(parsed.draftText, '底稿正文')
  })

  it('handoffSession / handoffSessionWithOptions 描述符的 result codec 同样保留两字段', () => {
    for (const method of ['handoffSession', 'handoffSessionWithOptions']) {
      const item = REWIND_INVOCATIONS.find(invocation => invocation.method === method)
      assert.notEqual(item, undefined, method)
      const parsed = item.result.create().parse({ ok: true, sessionId: 's1', title: 'T', deferredPrompt: true, draftText: '底稿正文' })
      assert.equal(parsed.deferredPrompt, true, method)
      assert.equal(parsed.draftText, '底稿正文', method)
    }
  })

  it('未声明的字段仍然被剥掉（只显式声明，不放宽为 passthrough）', () => {
    const parsed = handoffResultSchema.parse({ ok: true, unknownField: 'x' })
    assert.equal('unknownField' in parsed, false)
  })
})
