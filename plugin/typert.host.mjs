// typert.host.mjs — 手写 Typert HOST 清单（exports './typert'，typert-loader
// 自动注册）。service 'ktRewind' 的 10 个方法描述符与 client Remote 贡献共用
// lib/wire.mjs 的 REWIND_INVOCATIONS（两端 codec 永不漂移）。

import { REWIND_INVOCATIONS } from './lib/wire.mjs'

/** Host Typert manifest（typert-loader 校验）。 */
export const TYPERT = Object.freeze({
  package: 'dsh-kt-rewind',
  face: 'host',
  schemas: Object.freeze([]),
  invocations: REWIND_INVOCATIONS,
  model: Object.freeze({
    services: Object.freeze([]),
    events: Object.freeze([]),
    objects: Object.freeze([]),
  }),
})
