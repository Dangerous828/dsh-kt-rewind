// test/handoff-draft.test.mjs — 交接底稿预写管理器与纯函数素材/图片校验。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createHandoffDraftManager, keyForSurfaceSeqs } from '../lib/handoff-draft.mjs'
import { buildHandoffBasePrompt, buildHandoffSourceMaterial, normalizeHandoffImages } from '../lib/handoff.mjs'

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const tick = (ms = 5) => new Promise(resolve => setTimeout(resolve, ms))

describe('keyForSurfaceSeqs', () => {
  it('稳定且包含长度，增删改序均改变 key', () => {
    const a = keyForSurfaceSeqs([1, 2, 3])
    assert.equal(typeof a, 'string')
    assert.ok(a.length <= 20)
    assert.equal(a, keyForSurfaceSeqs([1, 2, 3]))
    assert.notEqual(a, keyForSurfaceSeqs([1, 2, 3, 4]))
    assert.notEqual(a, keyForSurfaceSeqs([1, 2]))
    assert.notEqual(a, keyForSurfaceSeqs([3, 2, 1]))
    assert.notEqual(a, keyForSurfaceSeqs([1, 23]))
    assert.notEqual(keyForSurfaceSeqs([1, 23]), keyForSurfaceSeqs([12, 3]))
    assert.equal(keyForSurfaceSeqs(undefined), keyForSurfaceSeqs([]))
  })
})

describe('createHandoffDraftManager', () => {
  it('同 key 命中 ready 且 peek 非消费式；不同 key 不命中', async () => {
    const m = createHandoffDraftManager({ getLive: () => ({}), now: () => 12345 })
    assert.equal(m.status('s1', 'k1'), 'idle')
    assert.equal(m.peek('s1', 'k1'), null)

    const r = m.ensure({ sessionId: 's1', key: 'k1', generate: async () => ({ ok: true, markdown: '底稿一' }) })
    assert.deepEqual(r, { started: true, status: 'preparing' })
    assert.equal(m.status('s1', 'k1'), 'preparing')
    await tick()
    assert.equal(m.status('s1', 'k1'), 'ready')
    assert.deepEqual(m.peek('s1', 'k1'), { markdown: '底稿一', createdAt: 12345 })
    assert.equal(m.peek('s1', 'k1')?.markdown, '底稿一')
    assert.equal(m.status('s1', 'k1'), 'ready', 'peek 不消费草稿')
    assert.equal(m.status('s1', 'k2'), 'idle')
    assert.equal(m.peek('s1', 'k2'), null)
    m.dispose()
  })

  it('generate 返回纯字符串也兼容', async () => {
    const m = createHandoffDraftManager()
    m.ensure({ sessionId: 's1', key: 'k', generate: () => '纯文本底稿' })
    const res = await m.ensureAndWait({ sessionId: 's1', key: 'k', generate: () => { throw new Error('不应再跑') } })
    assert.deepEqual(res, { ok: true, markdown: '纯文本底稿', fromDraft: true })
    m.dispose()
  })

  it('invalidate 递增 epoch、中止在跑流并丢弃迟到结果、重置 failCount', async () => {
    const d = deferred()
    let seenSignal
    const m = createHandoffDraftManager({ getLive: () => ({}), maxConsecutiveFailures: 2 })
    // 先制造两次后台失败触发熔断
    for (let i = 0; i < 2; i += 1) {
      m.ensure({ sessionId: 's1', key: `fail-${i}`, background: true, generate: async () => ({ ok: false, error: 'boom' }) })
      await tick()
    }
    assert.equal(m.ensure({ sessionId: 's1', key: 'fail-more', background: true, generate: async () => 'x' }).reason, 'max-failures')

    m.ensure({
      sessionId: 's1',
      key: 'k1',
      generate: (signal) => { seenSignal = signal; return d.promise },
    })
    await tick()
    assert.equal(seenSignal.aborted, false)
    m.invalidate('s1')
    assert.equal(seenSignal.aborted, true, 'invalidate 中止在跑流')
    assert.equal(m.status('s1', 'k1'), 'idle')

    // 迟到成功不得写入 ready
    d.resolve({ ok: true, markdown: '脏底稿' })
    await tick()
    assert.equal(m.status('s1', 'k1'), 'idle')
    assert.equal(m.peek('s1', 'k1'), null)
    // failCount 已被 invalidate 重置，后台可再启动
    assert.equal(m.ensure({ sessionId: 's1', key: 'after-reset', background: true, generate: async () => 'ok' }).started, true)
    m.dispose()
  })

  it('不同 key 的新任务替换在跑旧任务，旧任务迟到结果不覆盖新草稿', async () => {
    const d1 = deferred()
    const m = createHandoffDraftManager()
    m.ensure({ sessionId: 's1', key: 'k1', generate: () => d1.promise })
    await tick()
    m.ensure({ sessionId: 's1', key: 'k2', generate: async () => ({ ok: true, markdown: '新 key 底稿' }) })
    await tick()
    assert.equal(m.status('s1', 'k2'), 'ready')
    d1.resolve({ ok: true, markdown: '旧 key 迟到底稿' })
    await tick()
    assert.equal(m.peek('s1', 'k2')?.markdown, '新 key 底稿')
    assert.equal(m.peek('s1', 'k1'), null)
    m.dispose()
  })

  it('ensureAndWait 并发去重只跑一次 generate，随后直接命中 ready', async () => {
    const d = deferred()
    let calls = 0
    const m = createHandoffDraftManager()
    const generate = () => { calls += 1; return d.promise }
    const p1 = m.ensureAndWait({ sessionId: 's1', key: 'k1', generate })
    const p2 = m.ensureAndWait({ sessionId: 's1', key: 'k1', generate })
    await tick()
    assert.equal(calls, 1)
    d.resolve({ ok: true, markdown: '共享底稿' })
    const [r1, r2] = await Promise.all([p1, p2])
    assert.deepEqual(r1, { ok: true, markdown: '共享底稿', fromDraft: true })
    assert.deepEqual(r2, { ok: true, markdown: '共享底稿', fromDraft: true })
    const r3 = await m.ensureAndWait({ sessionId: 's1', key: 'k1', generate })
    assert.equal(r3.markdown, '共享底稿')
    assert.equal(calls, 1)
    m.dispose()
  })

  it('ensureAndWait 超时返回 timeout:true 但不杀在跑任务，完成后仍可命中', async () => {
    const d = deferred()
    let calls = 0
    const m = createHandoffDraftManager()
    const generate = () => { calls += 1; return d.promise }
    const slow = await m.ensureAndWait({ sessionId: 's1', key: 'k1', generate, waitMs: 20 })
    assert.equal(slow.ok, false)
    assert.equal(slow.timeout, true)
    assert.match(slow.error, /超时/u)

    d.resolve({ ok: true, markdown: '迟到但有效的底稿' })
    await tick()
    const hit = await m.ensureAndWait({ sessionId: 's1', key: 'k1', generate })
    assert.deepEqual(hit, { ok: true, markdown: '迟到但有效的底稿', fromDraft: true })
    assert.equal(calls, 1)
    m.dispose()
  })

  it('background 遵守 handoffPrebuild 开关与全局并发上限，非 background 不受并发上限阻塞', async () => {
    const live = { handoffPrebuild: false }
    const m = createHandoffDraftManager({ getLive: () => live, maxBackgroundInflight: 1 })
    const genOff = () => 'x'
    assert.deepEqual(m.ensure({ sessionId: 's1', key: 'k1', background: true, generate: genOff }), { started: false, status: 'idle', reason: 'disabled' })
    assert.equal(m.ensure({ sessionId: 's1', key: 'k1', background: false, generate: async () => '手动底稿' }).started, true)
    await tick()
    assert.equal(m.peek('s1', 'k1').markdown, '手动底稿')

    live.handoffPrebuild = true
    const d1 = deferred()
    const d2 = deferred()
    assert.equal(m.ensure({ sessionId: 's2', key: 'k2', background: true, generate: () => d1.promise }).started, true)
    assert.equal(m.ensure({ sessionId: 's3', key: 'k3', background: true, generate: () => d2.promise }).reason, 'busy')
    assert.equal(m.ensure({ sessionId: 's3', key: 'k3', background: false, generate: () => d2.promise }).started, true, '非后台任务不受全局后台并发上限限制')
    d1.resolve({ ok: true, markdown: 'bg2' })
    d2.resolve({ ok: true, markdown: 'fg3' })
    await tick()
    m.dispose()
  })

  it('dispose 幂等、中止在跑任务并清空缓存', async () => {
    const d = deferred()
    let signal
    const m = createHandoffDraftManager()
    m.ensure({ sessionId: 's1', key: 'k1', generate: (s) => { signal = s; return d.promise } })
    await tick()
    m.dispose()
    m.dispose()
    assert.equal(signal.aborted, true)
    assert.equal(m.peek('s1', 'k1'), null)
    assert.equal(m.status('s1', 'k1'), 'idle')
    d.resolve({ ok: true, markdown: 'late' })
    await tick()
    assert.equal(m.peek('s1', 'k1'), null)
  })
})

describe('handoff 素材与图片纯函数', () => {
  it('buildHandoffSourceMaterial 提取压缩摘要与最初目标并按 surfaceSeqs 过滤', () => {
    const events = [
      { type: 'user/message', seq: 1, surfaceOp: 'append', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '最初目标：做 X'.repeat(10) }] } },
      { type: 'user/message', seq: 2, surfaceOp: 'append', data: { role: 'user', source: { kind: 'plugin:kt-rewind-compact' }, content: [{ type: 'text', text: '压缩摘要：已完成 A 和 B' }] } },
      { type: 'user/message', seq: 99, surfaceOp: 'append', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '已被遮蔽的旧消息' }] } },
      { type: 'assistant/message', seq: 3, surfaceOp: 'append', data: { message: { content: [{ type: 'text', text: '实现中' }] } } },
    ]
    const material = buildHandoffSourceMaterial(events, { surfaceSeqs: [1, 2, 3], firstMessageChars: 20 })
    assert.ok(material.firstUserText.length <= 20)
    assert.match(material.firstUserText, /最初目标：做 X/u)
    assert.equal(material.priorSummaries, '压缩摘要：已完成 A 和 B')
    assert.match(material.transcript, /实现中/u)
    assert.equal(material.transcript.includes('已被遮蔽的旧消息'), false)
    assert.equal(material.priorSummaries.includes('最初目标'), false)

    const prompt = buildHandoffBasePrompt({
      title: '测试标题',
      transcript: material.transcript,
      priorSummaries: material.priorSummaries,
      firstUserText: material.firstUserText,
      precompactSummary: '近期进度预写摘要',
    })
    for (const heading of ['## 目标', '## 当前状态', '## 已决事项', '## 关键文件与资料', '## 下一步', '## 建议技能']) {
      assert.ok(prompt.system.includes(heading), heading)
    }
    assert.match(prompt.system, /4500/u)
    assert.match(prompt.user, /近期进度预写摘要/u)
    assert.equal(prompt.system.includes('下一段对话的重点'), false)
  })

  it('normalizeHandoffImages 校验数量、类型、base64、大小并清洗文件名', () => {
    assert.deepEqual(normalizeHandoffImages(undefined), { ok: true, images: [] })
    assert.deepEqual(normalizeHandoffImages('bad'), { ok: true, images: [] })
    const one = Buffer.from('hello').toString('base64')
    const good = normalizeHandoffImages([{ name: '../目录/a\nb.png', mediaType: 'image/jpg', data: ` \n${one}\n ` }])
    assert.equal(good.ok, true)
    assert.deepEqual(good.images, [{ name: 'ab.png', mediaType: 'image/jpeg', data: one }])

    const unnamed = normalizeHandoffImages([{ data: one, mediaType: 'image/webp' }])
    assert.equal(unnamed.images[0].name, 'image-1.webp')
    const longName = normalizeHandoffImages([{ name: '长'.repeat(100), mediaType: 'image/gif', data: one }])
    assert.ok(Array.from(longName.images[0].name).length <= 80)

    assert.equal(normalizeHandoffImages(Array.from({ length: 7 }, () => ({ mediaType: 'image/png', data: one }))).ok, false)
    assert.equal(normalizeHandoffImages([{ mediaType: 'image/svg+xml', data: one }]).ok, false)
    assert.equal(normalizeHandoffImages([{ mediaType: 'image/png', data: 'not-base64!' }]).ok, false)
    assert.equal(normalizeHandoffImages([{ mediaType: 'image/png', data: 'abcde' }]).ok, false)
    const tooBig = `${'A'.repeat(16 * 1024 * 1024)}AAAA`
    const oversize = normalizeHandoffImages([{ mediaType: 'image/png', data: tooBig }])
    assert.equal(oversize.ok, false)
    assert.match(oversize.error, /12MB/u)
  })
})
