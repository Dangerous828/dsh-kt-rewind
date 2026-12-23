import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createPrecompactManager, sameSeqList } from '../lib/precompact.mjs'

function deferred() {
  let resolve
  const promise = new Promise(r => { resolve = r })
  return { promise, resolve }
}

function makeManager(overrides = {}) {
  const live = { precompactBackground: true, compactReplaceNative: true, ...overrides.live }
  const calls = []
  const deferreds = []
  const generate = overrides.generate ?? ((args) => {
    calls.push(args)
    const d = deferred()
    deferreds.push({ d, args })
    return d.promise
  })
  const manager = createPrecompactManager({ getLive: () => live, generate, leadTokens: 60_000, maxConsecutiveFailures: 2 })
  return { manager, live, calls, deferreds }
}

describe('createPrecompactManager（后台预写草稿安全状态机）', () => {
  it('未开启替代原生压缩或低于提前量时不启动，达到提前量后后台启动且不抛未处理拒绝', async () => {
    const env = makeManager()
    const disabledEnv = makeManager({ live: { compactReplaceNative: false } })
    assert.equal(disabledEnv.manager.maybeStart({ sessionId: 's1', contextTokens: 1_000_000, triggerTokens: 900_000, shadowedSeqs: [1, 2] }).started, false)
    assert.equal(env.manager.maybeStart({ sessionId: 's1', contextTokens: 830_000, triggerTokens: 900_000, shadowedSeqs: [1, 2] }).reason, 'below-lead')

    const r = env.manager.maybeStart({ sessionId: 's1', contextTokens: 850_000, triggerTokens: 900_000, shadowedSeqs: [1, 2] })
    assert.equal(r.started, true)
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(env.deferreds.length, 1)
    env.deferreds[0].d.resolve({ ok: true, markdown: '草稿一' })
    const got = await env.manager.takeMatching({ sessionId: 's1', shadowedSeqs: [1, 2] })
    assert.equal(got?.markdown, '草稿一')
    assert.equal(env.manager.status('s1').hasDraft, false, '取走后草稿被消费')
  })

  it('草稿区间与待压缩区间不完全一致时不交草稿', async () => {
    const env = makeManager()
    env.manager.maybeStart({ sessionId: 's1', contextTokens: 860_000, triggerTokens: 900_000, shadowedSeqs: [1, 2, 3] })
    await Promise.resolve()
    await Promise.resolve()
    env.deferreds[0].d.resolve({ ok: true, markdown: '旧区间草稿' })
    await env.manager.takeMatching({ sessionId: 's1', shadowedSeqs: [1, 2, 3, 4], timeoutMs: 20 })
    // 区间不一致时旧草稿仍在，等真正匹配时才交
    const exact = await env.manager.takeMatching({ sessionId: 's1', shadowedSeqs: [1, 2, 3] })
    assert.equal(exact?.markdown, '旧区间草稿')
  })

  it('回退类 invalidate 中断在跑流、进入冷静期并阻止使用迟到结果；直到现场压缩成功才恢复', async () => {
    const env = makeManager()
    env.manager.maybeStart({ sessionId: 's1', contextTokens: 860_000, triggerTokens: 900_000, shadowedSeqs: [1, 2] })
    await Promise.resolve()
    await Promise.resolve()
    const inflightArgs = env.deferreds[0].args

    env.manager.invalidate('s1', { rewind: true, reason: 'rewindTo' })
    assert.equal(inflightArgs.signal.aborted, true, '在跑的后台流被中止')
    assert.equal(env.manager.status('s1').cooldown, true)

    // 旧任务即使迟到返回成功，也不能进入草稿（epoch 已失效）
    env.deferreds[0].d.resolve({ ok: true, markdown: '迟到脏草稿' })
    await new Promise(r => setTimeout(r, 10))
    assert.equal(env.manager.status('s1').hasDraft, false)
    assert.equal(env.manager.maybeStart({ sessionId: 's1', contextTokens: 890_000, triggerTokens: 900_000, shadowedSeqs: [1, 2] }).reason, 'cooldown')
    assert.equal(await env.manager.takeMatching({ sessionId: 's1', shadowedSeqs: [1, 2], timeoutMs: 20 }), null)

    // 现场压缩成功后恢复
    env.manager.noteCompactionSucceeded('s1')
    assert.equal(env.manager.status('s1').cooldown, false)
    assert.equal(env.manager.maybeStart({ sessionId: 's1', contextTokens: 880_000, triggerTokens: 900_000, shadowedSeqs: [10, 11] }).started, true)
  })

  it('takeMatching 可在同 epoch 同区间下等待在跑任务完成', async () => {
    const env = makeManager({
      generate: async () => ({ ok: true, markdown: '即时完成草稿', provider: 'p', model: 'm' }),
    })
    env.manager.maybeStart({ sessionId: 's1', contextTokens: 895_000, triggerTokens: 900_000, shadowedSeqs: [5, 6] })
    const got = await env.manager.takeMatching({ sessionId: 's1', shadowedSeqs: [5, 6], timeoutMs: 1000 })
    assert.equal(got?.markdown, '即时完成草稿')
  })

  it('连续失败达到上限后暂停本周期预写，成功后重置失败计数', async () => {
    let n = 0
    const env = makeManager({
      generate: async () => {
        n += 1
        return n <= 2 ? { ok: false, error: 'boom' } : { ok: true, markdown: '恢复草稿' }
      },
    })
    for (let i = 0; i < 2; i += 1) {
      const r = env.manager.maybeStart({ sessionId: 's1', contextTokens: 890_000, triggerTokens: 900_000, shadowedSeqs: [i * 2 + 1, i * 2 + 2] })
      assert.equal(r.started, true)
      await new Promise(r => setTimeout(r, 5))
    }
    assert.equal(env.manager.status('s1').failCount, 2)
    assert.equal(env.manager.maybeStart({ sessionId: 's1', contextTokens: 895_000, triggerTokens: 900_000, shadowedSeqs: [30, 31] }).reason, 'max-failures')

    // 手动压缩成功后恢复
    env.manager.noteCompactionSucceeded('s1')
    assert.equal(env.manager.status('s1').failCount, 0)
    assert.equal(env.manager.maybeStart({ sessionId: 's1', contextTokens: 895_000, triggerTokens: 900_000, shadowedSeqs: [40, 41] }).started, true)
  })

  it('sameSeqList 逐元素严格比较', () => {
    assert.equal(sameSeqList([1, 2], [1, 2]), true)
    assert.equal(sameSeqList([1, 2], [2, 1]), false)
    assert.equal(sameSeqList([1], [1, 2]), false)
  })

  it('peek 非消费式返回草稿字段，冷静期或 invalidate 后返回 null', async () => {
    const env = makeManager({
      generate: async () => ({ ok: true, markdown: '供参考草稿', provider: 'p1', model: 'm1' }),
    })
    assert.equal(env.manager.peek('s1'), null)
    env.manager.maybeStart({ sessionId: 's1', contextTokens: 895_000, triggerTokens: 900_000, shadowedSeqs: [5, 6] })
    await new Promise(r => setTimeout(r, 5))
    const peeked = env.manager.peek('s1')
    assert.equal(peeked.markdown, '供参考草稿')
    assert.deepEqual(peeked.shadowedSeqs, [5, 6])
    assert.equal(peeked.provider, 'p1')
    assert.equal(peeked.model, 'm1')
    assert.equal(typeof peeked.createdAt, 'number')
    assert.equal(env.manager.peek('s1').markdown, '供参考草稿', 'peek 两次仍在')
    // 草稿未被 peek 消费，takeMatching 仍能正常取走
    const taken = await env.manager.takeMatching({ sessionId: 's1', shadowedSeqs: [5, 6], timeoutMs: 50 })
    assert.equal(taken.markdown, '供参考草稿')
    assert.equal(env.manager.peek('s1'), null)

    // 冷静期不返回
    env.manager.maybeStart({ sessionId: 's1', contextTokens: 895_000, triggerTokens: 900_000, shadowedSeqs: [5, 6] })
    await new Promise(r => setTimeout(r, 5))
    assert.ok(env.manager.peek('s1'))
    env.manager.invalidate('s1', { rewind: true })
    assert.equal(env.manager.peek('s1'), null)

    env.manager.noteCompactionSucceeded('s1')
    env.manager.maybeStart({ sessionId: 's1', contextTokens: 895_000, triggerTokens: 900_000, shadowedSeqs: [5, 6] })
    await new Promise(r => setTimeout(r, 5))
    assert.ok(env.manager.peek('s1'))
    env.manager.noteCompactionStarted('s1')
    assert.equal(env.manager.peek('s1'), null, 'epoch 变化后旧草稿不可见')
  })
})
