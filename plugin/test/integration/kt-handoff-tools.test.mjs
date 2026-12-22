// test/integration/kt-handoff-tools.test.mjs — 真实 ToolsService：插件通过
// ctx.inject(['tools']) 注册 kt_handoff（不依赖 fake tools 服务）。

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { ToolsService } from '@deepseek-ai/dsh-tools'
import { mountPlugin } from '../helpers/ctx-harness.mjs'

describe('kt_handoff 真实工具注册', () => {
  it('ToolsService 挂载后 names/registered 可见 kt_handoff（independent，三个字符串参数）', async (t) => {
    const fakeSystemPrompt = {
      tools() { return () => {} },
      section() { return () => {} },
      getSectionOrder() { return 0 },
    }
    const app = await mountPlugin({ services: { systemPrompt: fakeSystemPrompt } })
    t.after(() => app.dispose())
    await app.root.plugin(ToolsService)
    // ctx.inject(['tools']) 的回调在服务可用后触发
    await new Promise(resolve => setTimeout(resolve, 20))
    const tools = app.root.get('tools')
    assert.ok(tools, 'tools service mounted')
    assert.equal(tools.names().known.has('kt_handoff'), true)
    const tool = tools.registered('kt_handoff', undefined)
    assert.ok(tool, 'kt_handoff registered')
    assert.equal(tool.host, 'independent')
    assert.equal(tool.name, 'kt_handoff')
    assert.deepEqual(Object.keys(tool.parameters.properties).sort(), ['handoff', 'task', 'title'])
    assert.equal(tool.parameters.properties.handoff.type, 'string')
    assert.equal(tool.parameters.properties.task.type, 'string')
    assert.equal(tool.parameters.properties.title.type, 'string')
    assert.deepEqual(tool.parameters.required ?? [], [])
    assert.equal(typeof tool.execute, 'function')
    assert.equal(typeof tool.output.render, 'function')
  })
})
