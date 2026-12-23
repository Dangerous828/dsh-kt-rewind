// lib/trash-titles.mjs — 回收站会话标题读取：manifest → 持久缓存（按 mtime/size 校验）→ 本地 zstd 日志前缀。

import fs from 'node:fs'
import fsSync from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { createZstdDecompress } from 'node:zlib'

const CACHE_VERSION = 1
const MAX_CACHE_ITEMS = 5000
const SCAN_CONCURRENCY = 16
const EXTRACT_CONCURRENCY = 8
const USER_FALLBACK_MAX_CHARS = 50
const DEFAULT_MAX_TEXT_BYTES = 8 * 1024 * 1024
const ZSTD_MAGIC = 0xFD2FB528

/**
 * 计算单个 zstd 帧的字节长度（DSH 会话日志是逐事件拼接的独立 zstd 帧，
 * 直接 pipe 进单个 createZstdDecompress 会在第 1 帧后报 Unknown frame descriptor）。
 * @returns {number} 帧长；0 表示输入尚不完整；负数表示非法帧头。
 */
function zstdFrameLength(buf, start, end) {
  if (start + 5 > end) return 0
  if (buf.readUInt32LE(start) !== ZSTD_MAGIC) return -1
  const fhd = buf[start + 4]
  const fcsFlag = fhd >> 6
  const single = (fhd & 32) !== 0
  const checksum = (fhd & 4) !== 0
  const didFlag = fhd & 3
  const didBytes = didFlag === 3 ? 4 : didFlag
  const fcsBytes = fcsFlag === 0 ? (single ? 1 : 0) : fcsFlag === 1 ? 2 : fcsFlag === 2 ? 4 : 8
  let p = start + 5 + (single ? 0 : 1) + didBytes + fcsBytes
  if (p > end) return 0
  while (true) {
    if (p + 3 > end) return 0
    const bh = buf.readUIntLE(p, 3)
    p += 3
    const last = bh & 1
    const blockType = (bh >> 1) & 3
    if (blockType === 3) return -1
    const blockSize = bh >>> 3
    p += blockType === 1 ? 1 : blockSize
    if (p > end) return 0
    if (last === 1) break
  }
  return p - start + (checksum ? 4 : 0)
}

function decompressFrame(frame) {
  return new Promise((resolve) => {
    const chunks = []
    const stream = createZstdDecompress()
    const cleanup = () => {
      stream.removeListener('data', onData)
      stream.removeListener('end', onEnd)
      stream.removeListener('error', onError)
    }
    const onData = (chunk) => { chunks.push(chunk) }
    const onEnd = () => {
      cleanup()
      stream.destroy()
      resolve(Buffer.concat(chunks))
    }
    const onError = () => {
      cleanup()
      stream.destroy()
      resolve(null)
    }
    stream.on('data', onData)
    stream.once('end', onEnd)
    stream.once('error', onError)
    stream.end(frame)
  })
}

/** 流式解压会话日志前缀，最多保留 maxTextBytes 解压文本。 */
async function readPrefixText(logPath, maxTextBytes) {
  const readStream = fs.createReadStream(logPath, { highWaterMark: 128 * 1024 })
  const chunks = []
  let total = 0
  let pending = Buffer.alloc(0)
  try {
    for await (const raw of readStream) {
      pending = pending.length === 0 ? raw : Buffer.concat([pending, raw])
      let offset = 0
      let corrupt = false
      while (offset < pending.length) {
        const len = zstdFrameLength(pending, offset, pending.length)
        if (len === 0) break
        if (len < 0) {
          corrupt = true
          break
        }
        const decoded = await decompressFrame(pending.subarray(offset, offset + len))
        offset += len
        if (decoded !== null) {
          chunks.push(decoded)
          total += decoded.length
        }
        if (total >= maxTextBytes) break
      }
      pending = pending.subarray(offset)
      if (corrupt || total >= maxTextBytes || pending.length > 64 * 1024 * 1024) break
    }
  } catch {
    // 读取中断时保留已解出的前缀文本
  } finally {
    readStream.destroy()
  }
  return Buffer.concat(chunks, Math.min(total, maxTextBytes)).toString('utf8')
}

const ENVELOPE_TAGS = new Set([
  'system-reminder',
  'environment_context',
  'environment',
  'approval-policy',
  'user-prompt-submit-hook',
  'local-command-stdout',
  'command-name',
  'command-message',
  'command-args',
])

/** 是否为注入的 envelope/标签块（按结构判断，而不是硬编码前缀）。 */
function isInjectedEnvelope(text) {
  const trimmed = text.trim()
  if (trimmed === '') return true
  if (/^The approval policy changed\b/u.test(trimmed)) return true
  if (!trimmed.startsWith('<')) return false
  // 整条消息只由标签块组成（可连续多个 envelope）
  let rest = trimmed
  const block = /^<([A-Za-z][\w:-]*)(?:\s[^>]*)?>[\s\S]*?<\/\1>/u
  let matched = false
  while (rest !== '') {
    const found = rest.match(block)
    if (found === null) break
    matched = true
    rest = rest.slice(found[0].length).trim()
  }
  if (matched && rest === '') return true
  const leading = trimmed.match(/^<([A-Za-z][\w:-]*)\b/u)
  if (leading !== null && ENVELOPE_TAGS.has(leading[1].toLowerCase())) return true
  return false
}

function titleFromText(text) {
  let title = ''
  let firstUser = ''
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    let event
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    if (event?.type === 'session/title') {
      const value = event.data?.title
      if (typeof value === 'string' && value.trim() !== '') title = value.trim()
      continue
    }
    if (firstUser === '' && event?.type === 'user/message' && event.data?.source?.kind === 'user') {
      const content = event.data.content
      const rawText = Array.isArray(content)
        ? content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('')
        : (typeof content === 'string' ? content : '')
      const normalized = rawText.replace(/\s+/g, ' ').trim()
      if (isInjectedEnvelope(normalized)) continue
      firstUser = Array.from(normalized).slice(0, USER_FALLBACK_MAX_CHARS).join('')
    }
  }
  return title || firstUser
}

async function runPool(items, concurrency, worker) {
  let cursor = 0
  async function run() {
    while (cursor < items.length) {
      const item = items[cursor++]
      await worker(item)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, run))
}

export function createTrashTitleReader({ trashDir, cacheFile, logger, maxTextBytes = DEFAULT_MAX_TEXT_BYTES }) {
  /** @type {Map<string, object> | null} */
  let memoryItems = null
  let persistChain = Promise.resolve()

  function ensureMemoryCache() {
    if (memoryItems !== null) return memoryItems
    memoryItems = new Map()
    try {
      const parsed = JSON.parse(fsSync.readFileSync(cacheFile, 'utf8'))
      const items = parsed?.version === CACHE_VERSION ? parsed.items : undefined
      if (items && typeof items === 'object' && !Array.isArray(items)) {
        for (const [id, item] of Object.entries(items)) {
          if (item && typeof item === 'object' && typeof item.title === 'string' && item.title !== '') {
            memoryItems.set(id, item)
          }
        }
      }
    } catch {
      // 无缓存或缓存损坏：从空缓存开始
    }
    return memoryItems
  }

  function rememberCacheItem(id, entry) {
    const items = ensureMemoryCache()
    const prev = items.get(id)
    items.delete(id)
    items.set(id, entry)
    return prev === undefined
      || prev.title !== entry.title
      || prev.trashId !== entry.trashId
      || prev.mtimeMs !== entry.mtimeMs
      || prev.size !== entry.size
  }

  function persistCache(silent) {
    const run = persistChain.then(() => {
      const items = ensureMemoryCache()
      const entries = [...items.entries()]
      if (entries.length > MAX_CACHE_ITEMS) {
        entries.sort((a, b) => (Number(a[1].cachedAt) || 0) - (Number(b[1].cachedAt) || 0))
        items.clear()
        for (const [id, item] of entries.slice(-MAX_CACHE_ITEMS)) items.set(id, item)
      }
      const obj = {}
      for (const [id, item] of items) obj[id] = item
      const payload = JSON.stringify({ version: CACHE_VERSION, items: obj })
      fsSync.mkdirSync(path.dirname(cacheFile), { recursive: true })
      const tmp = `${cacheFile}.tmp-${process.pid}`
      fsSync.writeFileSync(tmp, payload, 'utf8')
      fsSync.renameSync(tmp, cacheFile)
    })
    persistChain = run.catch((error) => {
      if (!silent) {
        try { logger?.warn?.(`回收站标题缓存写入失败：${error?.message ?? String(error)}`) } catch {}
      }
    })
    return persistChain
  }

  async function buildIndex() {
    const index = new Map()
    let dirs
    try {
      dirs = await fsp.readdir(trashDir, { withFileTypes: true })
    } catch {
      return index
    }
    const names = dirs.filter(d => d.isDirectory() && !d.isSymbolicLink()).map(d => d.name)
    await runPool(names, SCAN_CONCURRENCY, async (trashId) => {
      const dirPath = path.join(trashDir, trashId)
      let manifest
      try {
        manifest = JSON.parse(await fsp.readFile(path.join(dirPath, 'manifest.json'), 'utf8'))
      } catch {
        return
      }
      const sessionId = typeof manifest?.sessionId === 'string' ? manifest.sessionId : ''
      if (sessionId === '') return
      const manifestTitle = typeof manifest.title === 'string' && manifest.title.trim() !== '' ? manifest.title.trim() : ''
      const trashedAt = Number.isFinite(manifest.trashedAt) ? manifest.trashedAt : 0
      const logPath = path.join(dirPath, 'session', 'session.v4.jsonl.zstd')
      let stat = null
      try { stat = await fsp.stat(logPath) } catch {}
      const entry = {
        trashId,
        dirPath,
        logPath,
        mtimeMs: stat ? stat.mtimeMs : 0,
        size: stat ? stat.size : 0,
        hasLog: stat !== null,
        manifestTitle,
        trashedAt,
      }
      const prev = index.get(sessionId)
      // 同一会话多次入站：取 trashedAt 最新的条目（并列时优先有标题、再按 trashId 稳定排序）。
      const newer = prev === undefined
        || entry.trashedAt > prev.trashedAt
        || (entry.trashedAt === prev.trashedAt && manifestTitle !== '' && prev.manifestTitle === '')
        || (entry.trashedAt === prev.trashedAt && (manifestTitle !== '') === (prev.manifestTitle !== '') && trashId > prev.trashId)
      if (newer) index.set(sessionId, entry)
    })
    return index
  }

  function readCachedTitles() {
    const out = {}
    try {
      const parsed = JSON.parse(fsSync.readFileSync(cacheFile, 'utf8'))
      const items = parsed?.version === CACHE_VERSION ? parsed.items : undefined
      if (items && typeof items === 'object' && !Array.isArray(items)) {
        for (const [id, item] of Object.entries(items)) {
          if (typeof item?.title === 'string' && item.title !== '') out[id] = item.title
        }
      }
    } catch {
      return {}
    }
    return out
  }

  async function readTitles(sessionIds, options = {}) {
    const requested = []
    const seen = new Set()
    for (const id of Array.isArray(sessionIds) ? sessionIds : []) {
      if (typeof id !== 'string' || id === '' || seen.has(id)) continue
      seen.add(id)
      requested.push(id)
    }
    if (requested.length === 0) return {}
    ensureMemoryCache()
    const index = await buildIndex()
    const result = {}
    const toExtract = []
    let dirty = false
    for (const id of requested) {
      const entry = index.get(id)
      if (!entry) continue
      if (entry.manifestTitle !== '') {
        result[id] = entry.manifestTitle
        dirty = rememberCacheItem(id, {
          trashId: entry.trashId,
          mtimeMs: entry.mtimeMs,
          size: entry.size,
          title: entry.manifestTitle,
          cachedAt: Date.now(),
        }) || dirty
        continue
      }
      const cached = memoryItems.get(id)
      if (entry.hasLog && cached && cached.trashId === entry.trashId && cached.mtimeMs === entry.mtimeMs && cached.size === entry.size && typeof cached.title === 'string' && cached.title !== '') {
        result[id] = cached.title
      } else if (entry.hasLog) {
        toExtract.push([id, entry])
      }
    }
    await runPool(toExtract, EXTRACT_CONCURRENCY, async ([id, entry]) => {
      try {
        const text = await readPrefixText(entry.logPath, maxTextBytes)
        const title = titleFromText(text)
        if (title !== '') {
          result[id] = title
          dirty = rememberCacheItem(id, {
            trashId: entry.trashId,
            mtimeMs: entry.mtimeMs,
            size: entry.size,
            title,
            cachedAt: Date.now(),
          }) || dirty
        }
      } catch (error) {
        if (options?.silent !== true) {
          try { logger?.warn?.(`回收站日志标题读取失败：${error?.message ?? String(error)}`) } catch {}
        }
      }
    })
    if (dirty) await persistCache(options?.silent === true)
    return result
  }

  /** 内存缓存副本（不读盘），供宿主快照复用。 */
  function getMemoryTitles() {
    const out = {}
    for (const [id, item] of ensureMemoryCache()) {
      if (typeof item?.title === 'string' && item.title !== '') out[id] = item.title
    }
    return out
  }

  return { readCachedTitles, readTitles, getMemoryTitles }
}
