// test/checkpoints.test.mjs — 检查点纯函数：短号、预览、列表、归档清理计划。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  archivePrunePlan,
  formatCheckpointList,
  formatTime,
  isShortNumber,
  parseShortNumber,
  planShortNumbers,
  previewOfUserMessage,
  previewText,
  sortOldestFirst,
} from '../lib/checkpoints.mjs'

describe('短号工具', () => {
  it('isShortNumber / parseShortNumber 只接受正整数', () => {
    assert.equal(isShortNumber(1), true)
    assert.equal(isShortNumber(0), false)
    assert.equal(isShortNumber(-1), false)
    assert.equal(isShortNumber(1.5), false)
    assert.equal(isShortNumber('1'), false)
    assert.equal(parseShortNumber('12'), 12)
    assert.equal(parseShortNumber(' 3 '), 3)
    assert.equal(parseShortNumber('0'), undefined)
    assert.equal(parseShortNumber('01'), undefined)
    assert.equal(parseShortNumber('abc'), undefined)
  })

  it('planShortNumbers 每会话从 1 递增、补齐缺号、尊重水位、不复用', () => {
    const records = [
      { id: 'b', time: 200, seq: 5 },
      { id: 'a', time: 100, seq: 1, short: 1 },
      { id: 'c', time: 300, seq: 9, short: 3 },
    ]
    const plan = planShortNumbers(records, 0)
    assert.deepEqual(plan.assignments, [{ id: 'b', short: 4 }])
    assert.equal(plan.high, 4)

    const noRecords = planShortNumbers([], 7)
    assert.deepEqual(noRecords, { assignments: [], high: 7 })

    const next = planShortNumbers([{ id: 'x', time: 1, seq: 1 }], 7)
    assert.deepEqual(next.assignments, [{ id: 'x', short: 8 }])
    assert.equal(next.high, 8)
  })

  it('sortOldestFirst 按 time、seq、id 排序', () => {
    const sorted = sortOldestFirst([
      { id: 'b', time: 2, seq: 1 },
      { id: 'a', time: 1, seq: 2 },
      { id: 'c', time: 1, seq: 1 },
    ])
    assert.deepEqual(sorted.map(item => item.id), ['c', 'a', 'b'])
  })
})

describe('预览', () => {
  it('previewText 折叠空白并截断到 ~80 字符（含省略号）', () => {
    assert.equal(previewText('  hello\n\t world  '), 'hello world')
    const long = previewText('a'.repeat(100), 10)
    assert.equal(long.length, 10)
    assert.equal(long.endsWith('…'), true)
    assert.equal(Array.from(previewText('😀'.repeat(10), 5)).length, 5)
    assert.equal(previewText('abc', 80), 'abc')
    assert.equal(previewText('abc', NaN), 'abc')
    assert.equal(previewText('abc', Infinity), 'abc')
    assert.equal(previewText('a'.repeat(100), NaN), previewText('a'.repeat(100)))
  })

  it('previewOfUserMessage 只取 text 块并截断', () => {
    const data = {
      role: 'user',
      content: [
        { type: 'text', text: '第一段' },
        { type: 'image', url: 'ignored' },
        { type: 'text', text: '第二段 ' + 'x'.repeat(200) },
      ],
    }
    const preview = previewOfUserMessage(data, 80)
    assert.equal(preview.startsWith('第一段 第二段'), true)
    assert.equal(Array.from(preview).length, 80)
    assert.equal(preview.endsWith('…'), true)
    assert.equal(previewOfUserMessage({ content: 'bad' }), '')
  })
})

describe('formatCheckpointList / formatTime', () => {
  it('列表包含 short、时间、preview 与是否已回退', () => {
    const rows = [
      { short: 1, time: 1700000000000, preview: '第一条', rewound: true, seq: 3 },
      { short: 2, time: 1700000005000, preview: '第二条', rewound: false, seq: 8 },
    ]
    const text = formatCheckpointList(rows, { sessionId: 's1' })
    assert.match(text, /#1/u)
    assert.match(text, /#2/u)
    assert.match(text, /第一条/u)
    assert.match(text, /第二条/u)
    assert.match(text, /\[已回退\]/u)
    assert.match(text, /\[可回退\]/u)
    assert.match(text, /2023-11-14/u)
    assert.match(text, /session s1/u)
  })

  it('空列表给提示', () => {
    assert.match(formatCheckpointList([]), /还没有检查点/u)
  })

  it('formatTime 输出稳定 UTC 文本', () => {
    assert.equal(formatTime(0), '1970-01-01 00:00:00Z')
    assert.equal(formatTime(NaN), 'unknown-time')
  })
})

describe('archivePrunePlan（归档上限清理计划）', () => {
  const entry = (id, createdAt, bytes) => ({ id, createdAt, bytes })

  it('超过 maxArchives 时清最旧', () => {
    const plan = archivePrunePlan([entry('a', 1, 10), entry('b', 2, 10), entry('c', 3, 10)], { maxArchives: 2, maxArchiveBytes: 1000 })
    assert.deepEqual(plan.removeIds, ['a'])
    assert.deepEqual(plan.keepIds, ['b', 'c'])
  })

  it('超过 maxArchiveBytes 时从最旧清理，最新一条总是保留', () => {
    const plan = archivePrunePlan([entry('a', 1, 60), entry('b', 2, 60), entry('c', 3, 60)], { maxArchives: 10, maxArchiveBytes: 100 })
    assert.deepEqual(plan.removeIds, ['a', 'b'])
    assert.deepEqual(plan.keepIds, ['c'])
    const single = archivePrunePlan([entry('a', 1, 1000)], { maxArchives: 10, maxArchiveBytes: 100 })
    assert.deepEqual(single.removeIds, [])
  })
})
