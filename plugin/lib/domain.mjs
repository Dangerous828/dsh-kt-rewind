// lib/domain.mjs — 'kt-rewind' 存储领域声明（检查点记录 + 每会话短号水位）。

import { z } from 'zod'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { DOMAIN_NAME, LIMITS } from './constants.mjs'

/**
 * 检查点记录（存储域 kt-rewind 的 checkpoints 表）：
 * {id, short, sessionId, seq, time, kind, preview}。
 * seq = 该条 user/message 事件的 seq；preview = 用户消息文本前 ~80 字。
 */
export const ktRewindCheckpointSchema = z.object({
  id: z.string().min(1),
  short: z.number().int().positive().optional(),
  sessionId: z.string().min(1),
  seq: z.number().int().nonnegative(),
  time: z.number().int().nonnegative(),
  kind: z.enum(['auto', 'manual']),
  preview: z.string().max(LIMITS.PREVIEW_LENGTH + 8),
})

/**
 * 领域 global 槽：每会话短号计数水位（shortCounters[sessionId] = 已分配最大短号）。
 * 只增不减，记录被清理也不会导致短号复用。
 */
const shortCounterGlobal = {
  schema: z.object({
    shortCounters: z.record(z.string(), z.number().int().nonnegative()),
  }),
  initial: { shortCounters: {} },
}

/** 'kt-rewind' 领域 spec：一张 checkpoints 表，键为检查点 id；version 1。 */
export const ktRewindDomainSpec = defineDomain({
  name: DOMAIN_NAME,
  version: 1,
  // 每条检查点一个文件：发消息只写一条记录 + 小 global，不再整表重写；
  // storage-json 会自动从旧版单文件布局 bootstrap 迁移。
  layout: 'per-record',
  global: shortCounterGlobal,
  tables: { checkpoints: domainTable(ktRewindCheckpointSchema) },
})
