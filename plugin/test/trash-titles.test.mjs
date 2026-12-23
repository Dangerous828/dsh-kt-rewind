// test/trash-titles.test.mjs — 回收站本地日志标题读取与缓存。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { createTrashTitleReader } from '../lib/trash-titles.mjs'

async function writeTrashEntry(root, { trashId, sessionId, manifestTitle = '', events = [], multiFrame = false, trashedAt = Date.now() }) {
  const dir = path.join(root, trashId)
  const sessionDir = path.join(dir, 'session')
  await fs.mkdir(sessionDir, { recursive: true })
  await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify({
    version: 1,
    id: trashId,
    sessionId,
    title: manifestTitle,
    originalPath: `/original/${sessionId}`,
    trashedAt,
  }))
  const lines = events.map(event => JSON.stringify(event)).join('\n') + '\n'
  const packed = multiFrame
    ? Buffer.concat(events.map(event => zstdCompressSync(JSON.stringify(event) + '\n')))
    : zstdCompressSync(lines)
  const logPath = path.join(sessionDir, 'session.v4.jsonl.zstd')
  await fs.writeFile(logPath, packed)
  return { dir, logPath }
}

function userEvent(text, kind = 'user') {
  return { type: 'user/message', data: { source: { kind }, content: [{ type: 'text', text }] } }
}

describe('trash-titles', () => {
  it('优先 manifest.title，其次最后一条 session/title 与真实首句兜底，并写入持久缓存', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'trash-titles-'))
    t.after(() => fs.rm(root, { recursive: true, force: true }))
    const trashDir = path.join(root, 'trash')
    const cacheFile = path.join(root, 'tidy', 'trash-titles-cache.json')
    await fs.mkdir(trashDir, { recursive: true })

    await writeTrashEntry(trashDir, {
      trashId: 'trash-a',
      sessionId: 'sid-a',
      manifestTitle: '  清单优先标题  ',
      events: [{ type: 'session/title', seq: 1, data: { title: '日志标题不应采用' } }],
    })
    await writeTrashEntry(trashDir, {
      trashId: 'trash-b',
      sessionId: 'sid-b',
      multiFrame: true,
      events: [
        userEvent('多帧日志首句'),
        userEvent('技能目录噪声', 'skill-catalog'),
        { type: 'session/title', seq: 10, data: { title: '旧标题' } },
        { type: 'session/title', seq: 25, data: { title: '  多帧最新真实标题  ' } },
      ],
    })
    const longUserText = '  帮我整理一下\n\n  coke-web   和   app 里\r\n 待提交的改动，顺便检查一下单元测试是否都能跑通，不要漏掉任何细节与边界情况  '
    const expectedFallback = longUserText.replace(/\s+/g, ' ').trim().slice(0, 50)
    await writeTrashEntry(trashDir, {
      trashId: 'trash-c',
      sessionId: 'sid-c',
      events: [
        userEvent('技能目录说明', 'skill-catalog'),
        userEvent('<system-reminder>系统提醒不是用户提问</system-reminder>'),
        userEvent('The approval policy changed to never'),
        userEvent('   \n  '),
        userEvent(longUserText),
        userEvent('后面的第二句用户提问不该作为首句兜底'),
      ],
    })
    await writeTrashEntry(trashDir, {
      trashId: 'trash-d',
      sessionId: 'sid-d',
      events: [
        userEvent('<system-reminder>只有噪声</system-reminder>'),
        { type: 'session/title', seq: 3, data: { title: '   ' } },
      ],
    })

    const reader = createTrashTitleReader({ trashDir, cacheFile })
    assert.deepEqual(reader.readCachedTitles(), {})

    const ids = ['sid-a', 'sid-b', 'sid-c', 'sid-d', 'sid-a', 'not-in-trash']
    const t0 = performance.now()
    const first = await reader.readTitles(ids)
    const firstMs = performance.now() - t0
    assert.deepEqual(first, {
      'sid-a': '清单优先标题',
      'sid-b': '多帧最新真实标题',
      'sid-c': expectedFallback,
    })
    assert.equal(expectedFallback.length, 50)

    const onDisk = JSON.parse(await fs.readFile(cacheFile, 'utf8'))
    assert.equal(onDisk.version, 1)
    assert.deepEqual(Object.keys(onDisk.items).sort(), ['sid-a', 'sid-b', 'sid-c'])
    const statB = await fs.stat(path.join(trashDir, 'trash-b', 'session', 'session.v4.jsonl.zstd'))
    assert.equal(onDisk.items['sid-b'].trashId, 'trash-b')
    assert.equal(onDisk.items['sid-b'].size, statB.size)
    assert.equal(onDisk.items['sid-b'].mtimeMs, statB.mtimeMs)
    assert.equal(typeof onDisk.items['sid-b'].cachedAt, 'number')

    const cachedSync = reader.readCachedTitles()
    assert.deepEqual(cachedSync, { 'sid-a': '清单优先标题', 'sid-b': '多帧最新真实标题', 'sid-c': expectedFallback })

    const t1 = performance.now()
    const second = await reader.readTitles(['sid-b', 'sid-c'])
    const secondMs = performance.now() - t1
    assert.deepEqual(second, { 'sid-b': '多帧最新真实标题', 'sid-c': expectedFallback })
    assert.ok(secondMs < Math.max(firstMs, 200), `二次命中缓存应很快：first=${firstMs}ms second=${secondMs}ms`)

    // 日志文件 stat 变化后缓存失效，重新解压拿到新内容
    const newPacked = zstdCompressSync(JSON.stringify(userEvent('文件更新后的新首句提问')) + '\n')
    await fs.writeFile(path.join(trashDir, 'trash-c', 'session', 'session.v4.jsonl.zstd'), newPacked)
    const future = new Date(Date.now() + 120_000)
    await fs.utimes(path.join(trashDir, 'trash-c', 'session', 'session.v4.jsonl.zstd'), future, future)
    const third = await reader.readTitles(['sid-c'])
    assert.deepEqual(third, { 'sid-c': '文件更新后的新首句提问' })
  })

  it('前缀截断跳过坏尾行；并发 readTitles 不互相覆盖缓存条目', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'trash-titles-cap-'))
    t.after(() => fs.rm(root, { recursive: true, force: true }))
    const trashDir = path.join(root, 'trash')
    const cacheFile = path.join(root, 'cache', 'titles.json')
    await fs.mkdir(trashDir, { recursive: true })

    const expected = {}
    const ids = []
    for (let i = 0; i < 10; i++) {
      const sessionId = `cap-sid-${i}`
      ids.push(sessionId)
      expected[sessionId] = `批量标题-${i}`
      await writeTrashEntry(trashDir, {
        trashId: `cap-trash-${i}`,
        sessionId,
        events: [{ type: 'session/title', seq: 1, data: { title: `批量标题-${i}` } }],
      })
    }
    // 64KB 窗口内：首句用户消息在窗口前部，session/title 在大填充行之后（超出窗口）
    const hugeDir = path.join(trashDir, 'cap-trash-big')
    await fs.mkdir(path.join(hugeDir, 'session'), { recursive: true })
    await fs.writeFile(path.join(hugeDir, 'manifest.json'), JSON.stringify({ version: 1, id: 'cap-trash-big', sessionId: 'cap-big', title: '' }))
    const bigLines = [
      JSON.stringify(userEvent('窗口内首句提问')),
      JSON.stringify({ type: 'assistant/chunk', data: { text: '填'.repeat(2 * 1024 * 1024) } }),
      JSON.stringify({ type: 'session/title', data: { title: '窗口外标题不应读到' } }),
      '',
    ].join('\n')
    await fs.writeFile(path.join(hugeDir, 'session', 'session.v4.jsonl.zstd'), zstdCompressSync(bigLines))

    const reader = createTrashTitleReader({ trashDir, cacheFile, maxTextBytes: 64 * 1024 })
    const [part1, part2, big] = await Promise.all([
      reader.readTitles(ids.slice(0, 5)),
      reader.readTitles(ids.slice(5)),
      reader.readTitles(['cap-big', 'cap-big']),
    ])
    assert.deepEqual(part1, Object.fromEntries(ids.slice(0, 5).map(id => [id, expected[id]])))
    assert.deepEqual(part2, Object.fromEntries(ids.slice(5).map(id => [id, expected[id]])))
    assert.deepEqual(big, { 'cap-big': '窗口内首句提问' })

    const onDisk = JSON.parse(await fs.readFile(cacheFile, 'utf8'))
    assert.deepEqual(Object.keys(onDisk.items).sort(), [...ids, 'cap-big'].sort())
    assert.deepEqual(reader.readCachedTitles(), { ...expected, 'cap-big': '窗口内首句提问' })

    await fs.writeFile(cacheFile, '{ broken json')
    assert.deepEqual(reader.readCachedTitles(), {})
  })

  it('默认 8MB 窗口能覆盖 4.5MB 之后才出现的 session/title', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'trash-titles-8m-'))
    t.after(() => fs.rm(root, { recursive: true, force: true }))
    const trashDir = path.join(root, 'trash')
    const cacheFile = path.join(root, 'cache.json')
    await fs.mkdir(trashDir, { recursive: true })
    const filler = 'x'.repeat(200_000) // 单行 200KB，23 行约 4.6MB
    const events = [userEvent('较早的用户首句')]
    for (let i = 0; i < 23; i++) events.push({ type: 'assistant/chunk', data: { text: filler } })
    events.push({ type: 'session/title', seq: 99, data: { title: '4.5MB之后的正式标题' } })
    await writeTrashEntry(trashDir, { trashId: 'trash-late', sessionId: 'sid-late', events })

    const reader = createTrashTitleReader({ trashDir, cacheFile })
    assert.deepEqual(await reader.readTitles(['sid-late']), { 'sid-late': '4.5MB之后的正式标题' })
  })
})

describe('trash-titles 审计修复', () => {
  it('同一会话多次入站：取 trashedAt 最新的条目（与目录名顺序无关）', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'trash-titles-dedupe-'))
    t.after(() => fs.rm(root, { recursive: true, force: true }))
    const trashDir = path.join(root, 'trash')
    const cacheFile = path.join(root, 'cache.json')
    await fs.mkdir(trashDir, { recursive: true })
    // trash-z 目录名更靠后但更旧；trash-a 目录名靠前但最新
    await writeTrashEntry(trashDir, {
      trashId: 'trash-z',
      sessionId: 'sid-dup',
      trashedAt: 1000,
      events: [{ type: 'session/title', seq: 1, data: { title: '旧标题' } }],
    })
    await writeTrashEntry(trashDir, {
      trashId: 'trash-a',
      sessionId: 'sid-dup',
      trashedAt: 2000,
      events: [{ type: 'session/title', seq: 1, data: { title: '新标题' } }],
    })
    const reader = createTrashTitleReader({ trashDir, cacheFile })
    assert.deepEqual(await reader.readTitles(['sid-dup']), { 'sid-dup': '新标题' })
  })

  it('按结构过滤注入块：整条标签块/已知 envelope 跳过，保留真实首句', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'trash-titles-envelope-'))
    t.after(() => fs.rm(root, { recursive: true, force: true }))
    const trashDir = path.join(root, 'trash')
    const cacheFile = path.join(root, 'cache.json')
    await fs.mkdir(trashDir, { recursive: true })
    await writeTrashEntry(trashDir, {
      trashId: 'trash-env',
      sessionId: 'sid-env',
      events: [
        userEvent('  <custom-envelope>任意标签包住的注入块</custom-envelope>  '),
        userEvent('<environment_context>环境信息</environment_context>'),
        userEvent('<approval-policy>never</approval-policy>\n<local-command-stdout>输出</local-command-stdout>'),
        userEvent('<system-reminder>混入的提醒</system-reminder>'),
        userEvent('真正需要显示的首句标题'),
      ],
    })
    const reader = createTrashTitleReader({ trashDir, cacheFile })
    assert.deepEqual(await reader.readTitles(['sid-env']), { 'sid-env': '真正需要显示的首句标题' })
  })

  it('首句兜底按码点截断，不切坏 emoji 代理对', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'trash-titles-codepoint-'))
    t.after(() => fs.rm(root, { recursive: true, force: true }))
    const trashDir = path.join(root, 'trash')
    const cacheFile = path.join(root, 'cache.json')
    await fs.mkdir(trashDir, { recursive: true })
    const emojiText = '😀'.repeat(60)
    await writeTrashEntry(trashDir, {
      trashId: 'trash-emoji',
      sessionId: 'sid-emoji',
      events: [userEvent(emojiText)],
    })
    const reader = createTrashTitleReader({ trashDir, cacheFile })
    const result = await reader.readTitles(['sid-emoji'])
    assert.equal(result['sid-emoji'], '😀'.repeat(50))
    assert.equal(Array.from(result['sid-emoji']).length, 50)
  })
})
