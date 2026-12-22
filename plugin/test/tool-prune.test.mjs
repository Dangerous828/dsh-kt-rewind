// test/tool-prune.test.mjs — Alma 式旧工具输出老化（保留最新 20 条完整，旧的大输出清成占位符）。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { pruneOldToolResults, clearedToolContent, textCharsOfContent } from '../lib/tool-prune.mjs'
import { installCompactionOverride } from '../lib/compaction-engine.mjs'

function makeFakeSession(counts, withImageAt = -1) {
  const nodes = []
  const events = new Map()
  const appended = []
  const tokenMeterEstimateCalls = []
  let nextSeq = 1
  counts.forEach((chars, index) => {
    const seq = nextSeq
    nextSeq += 1
    nodes.push(seq)
    const content = [{ type: 'text', text: 'A'.repeat(chars) }]
    if (index === withImageAt) content.push({ type: 'image', data: 'img-data' })
    events.set(seq, {
      seq,
      type: 'tool/result',
      data: { message: { id: `m${seq}`, role: 'tool', source: { kind: 'tool', callId: `c${seq}` }, content } },
    })
  })
  const session = {
    surface: { nodes },
    eventAt(seq) { return events.get(seq) },
    deriveEventMessage(event) { return event.data.message },
    append(type, data, opts = {}) {
      const seq = nextSeq
      nextSeq += 1
      appended.push({ seq, type, data, opts })
      if (type === 'tool/result' && opts.surfaceOp?.op === 'replace') events.set(seq, { seq, type, data })
      return { seq }
    },
  }
  const tokenMeter = { estimateMessage(message) { tokenMeterEstimateCalls.push(message); return 123 } }
  return { session, events, appended, tokenMeter, tokenMeterEstimateCalls }
}

describe('pruneOldToolResults（旧工具输出老化）', () => {
  it('textCharsOfContent / clearedToolContent：只替换文本块，保留非文本块', () => {
    assert.equal(textCharsOfContent([{ type: 'text', text: 'abc' }, { type: 'image' }, { type: 'text', text: 'de' }]), 5)
    const cleared = clearedToolContent({ content: [{ type: 'text', text: 'aaa' }, { type: 'image', data: 'x' }, { type: 'text', text: 'bbb' }] }, '[cleared]')
    assert.deepEqual(cleared.content, [{ type: 'text', text: '[cleared]' }, { type: 'image', data: 'x' }])
    assert.equal(clearedToolContent({ content: [{ type: 'image' }] }, '[cleared]'), null)
  })

  it('普通步骤未到 300000 字符阈值不清理；force=true（压缩后）保留最新 20 条，旧的长输出清成占位符，短输出跳过', () => {
    // 2 条很短旧(20，替换后不会更短) + 5 条长旧(1000) + 20 条最近(1000) = 27 条
    const counts = [20, 20, 1000, 1000, 1000, 1000, 1000, ...Array(20).fill(1000)]
    const { session, events, appended, tokenMeter } = makeFakeSession(counts, 2)
    const originalSeq3 = events.get(3).data.message.content[0].text

    const below = pruneOldToolResults({ session, tokenMeter, force: false })
    assert.equal(below.pruned, 0)
    assert.equal(appended.length, 0)

    const result = pruneOldToolResults({ session, tokenMeter, force: true })
    assert.equal(result.pruned, 5, '只清 5 条长旧输出；2 条短旧输出跳过；最新 20 条完整保留')
    assert.equal(result.totalBefore, 2 * 20 + 25 * 1000)
    assert.equal(result.charsRemoved > 0, true)
    assert.equal(appended.length, 10, '每条替换前一个 compaction/prune + 一个 tool/result')
    for (let index = 0; index < 5; index += 1) {
      const pruneEvent = appended[index * 2]
      const replaceEvent = appended[index * 2 + 1]
      assert.equal(pruneEvent.type, 'compaction/prune')
      assert.deepEqual(pruneEvent.data.shadowedRange, { start: 3 + index, end: 3 + index })
      assert.deepEqual(pruneEvent.data.shadowedSeqs, [3 + index])
      assert.equal(pruneEvent.data.shadowedTokenCount, 123)
      assert.equal(replaceEvent.type, 'tool/result')
      assert.deepEqual(replaceEvent.opts.surfaceOp, { op: 'replace', startSeq: 3 + index, endSeq: 3 + index })
      assert.deepEqual(replaceEvent.opts.sourceEventSeqs, [3 + index])
      const content = replaceEvent.data.message.content
      assert.match(content[0].text, /^\[tool output cleared to save context: 1000 chars; original at 〔seq:\d+〕; use kt_recall to inspect\]$/u)
      assert.equal(content[0].text.includes(`〔seq:${3 + index}〕`), true)
      if (index === 0) assert.deepEqual(content[1], { type: 'image', data: 'img-data' }, '非文本块保留')
    }
    assert.equal(events.get(3).data.message.content[0].text, originalSeq3, '原事件未被修改')
    // 最新 20 条（seq 8..27）从未出现在替换事件里
    assert.equal(appended.some(entry => entry.type === 'tool/result' && entry.opts.surfaceOp.startSeq >= 8), false)
  })

  it('普通步骤总工具输出超过 300000 字符时自动清理旧输出（保留最新 20）', () => {
    const counts = [...Array(30).fill(10000), ...Array(20).fill(1000)] // 320000 chars
    const { session, appended, tokenMeter } = makeFakeSession(counts)
    const result = pruneOldToolResults({ session, tokenMeter, force: false })
    assert.equal(result.totalBefore, 320000)
    assert.equal(result.pruned, 30)
    assert.equal(appended.filter(entry => entry.type === 'tool/result').length, 30)
  })

  it('不设 600 字符下限：大量 500 字小输出累积超过阈值也会清理（保留最新 20，替换后更短才清）', () => {
    const counts = [...Array(700).fill(500), ...Array(20).fill(500)] // 720 条 × 500 = 360000 > 300000
    const { session, appended, tokenMeter } = makeFakeSession(counts)
    const result = pruneOldToolResults({ session, tokenMeter, force: false })
    assert.equal(result.totalBefore, 360000)
    assert.equal(result.pruned, 700)
    assert.equal(appended.filter(entry => entry.type === 'tool/result').length, 700)
    const firstReplacement = appended.find(entry => entry.type === 'tool/result').data.message.content[0].text
    assert.match(firstReplacement, /^\[tool output cleared to save context: 500 chars; original at 〔seq:1〕; use kt_recall to inspect\]$/u)
  })

  it('工具输出总数不超过保留条数时不清理；缺少 session/tokenMeter 时安全跳过', () => {
    const { session, appended, tokenMeter } = makeFakeSession([1000, 1000, 1000])
    const result = pruneOldToolResults({ session, tokenMeter, force: true })
    assert.equal(result.pruned, 0)
    assert.equal(appended.length, 0)
    assert.equal(pruneOldToolResults({ session: null, tokenMeter }).pruned, 0)
    assert.equal(pruneOldToolResults({ session, tokenMeter: null, force: true }).skipped, 'tokenMeter 不可用')
  })

  it('原生压缩引擎的 compactRegion / compactNow 成功后自动做 force 清理，dispose 恢复原方法', async () => {
    const dataDir = await import('node:fs/promises').then(fs => fs.mkdtemp('/tmp/kt-tool-prune-engine-'))
    const counts = [...Array(25).fill(1000)]
    const { session, appended, tokenMeter } = makeFakeSession(counts)
    const originalRegion = async function () { return { shadowedRange: { start: 1, end: 2 } } }
    const originalNow = async function () { return { shadowedRange: { start: 1, end: 2 } } }
    const engine = {
      config: { thresholdRatio: 0.8, headroomTokens: 65536, retainRatio: 0.16, maxTokens: 65536, modelPolicies: [] },
      summarize: async () => ({ summary: [{ type: 'text', text: 'x' }] }),
      compactRegion: originalRegion,
      compactNow: originalNow,
    }
    const ctx = {
      registry: { values: () => [{ fibers: [{ ctx: { get: name => name === 'compaction' ? engine : name === 'tokenMeter' ? tokenMeter : undefined } }] }] },
      get(name) { return name === 'tokenMeter' ? tokenMeter : undefined },
      on() { return () => {} },
      effect() {},
    }
    const live = { compactReplaceNative: false, compactThresholdPercent: 0 }
    const handle = installCompactionOverride({ ctx, getLive: () => live, dataDirOf: () => dataDir, warn: () => {} })
    assert.notEqual(engine.compactRegion, originalRegion)
    await engine.compactRegion(1, 2, { session })
    assert.equal(appended.length, 0, '开关关闭时不动 surface')
    live.compactReplaceNative = true
    await engine.compactRegion(1, 2, { session })
    assert.equal(appended.filter(entry => entry.type === 'tool/result').length, 5, '25 条旧输出 → 清掉 5 条，保留最新 20')
    handle.dispose()
    assert.equal(engine.compactRegion, originalRegion)
    assert.equal(engine.compactNow, originalNow)
    await import('node:fs/promises').then(fs => fs.rm(dataDir, { recursive: true, force: true }))
  })
})
