import test from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import path from 'node:path'

// 用假的 window.__ModuleLoader__ 捕获 factory，再以 mock ctx 走一遍 apply()：
// 校验注册的槽位、节点 Definition、remote 挂载描述符，不依赖浏览器/DOM。
test('client plugin registers marker node, overlay, actions and mounts ktRewind descriptors', async () => {
  let captured = null
  globalThis.window = {
    __ModuleLoader__: {
      load(definition) { captured = definition },
    },
  }
  try {
    const url = pathToFileURL(path.resolve(import.meta.dirname, 'index.js')).href + '?wiring-test'
    await import(url)
    assert.ok(captured, 'window.__ModuleLoader__.load should be called')
    assert.equal(captured.id, 'dsh-kt-rewind')

    const fakeReact = {
      createElement: () => null,
      Fragment: {},
      useState: () => [null, () => {}],
      useEffect: () => {},
      useMemo: (fn) => fn(),
      useRef: () => ({ current: null }),
      useSyncExternalStore: () => 'unknown',
    }
    const fakeReactDom = { createPortal: (node) => node }
    const plugin = captured.factory((name) => {
      if (name === 'react') return fakeReact
      if (name === 'react-dom') return fakeReactDom
      throw new Error('unexpected require ' + name)
    })
    assert.equal(plugin.name, 'dsh-kt-rewind')
    assert.deepEqual(plugin.inject, ['slots', 'remote', 'sessions', 'uiConversation', 'conversation', 'uiWorkspace'])

    const calls = { effects: [], nodeDefs: [], slots: [], mounts: [], injects: [] }
    const slots = {
      inject(slot, callback) { calls.slots.push(['inject', slot]); return callback() },
      register(options, component) {
        calls.slots.push(['register', options.name, options.key ?? options.id ?? null, typeof component])
        return () => {}
      },
    }
    const ctx = {
      effect(fn, label) { calls.effects.push(label); const disposer = fn(); return disposer || (() => {}) },
      uiConversation: { events: { register(definition) { calls.nodeDefs.push(definition); return () => {} } } },
      slots,
      remote: { async $mount(contribution) { calls.mounts.push(contribution); return () => {} } },
      inject(deps, callback) {
        calls.injects.push(deps)
        callback({
          remote: {
            ktRewind: {
              rewindTo: async () => ({ ok: true, value: { ok: true, affected: 1 } }),
              deleteMessage: async () => ({ ok: true, value: { ok: true, affected: 1 } }),
              deleteTurn: async () => ({ ok: true, value: { ok: true, affected: 3 } }),
              withdrawMessage: async () => ({ ok: true, value: { ok: true, affected: 1, text: '原文' } }),
            },
          },
          slots,
        })
      },
      sessions: { scope() { return undefined } },
      uiWorkspace: { openSession() {} },
      get() { return undefined },
    }
    await plugin.apply(ctx)

    assert.deepEqual(calls.nodeDefs.map((definition) => definition.kind), ['kt-rewind-marker', 'kt-rewind-compact'])
    assert.ok(calls.slots.some((entry) => entry[0] === 'register' && entry[1] === 'conversation.chat.node' && entry[2] === 'kt-rewind-marker'))
    assert.ok(calls.slots.some((entry) => entry[0] === 'register' && entry[1] === 'conversation.chat.node' && entry[2] === 'kt-rewind-compact' && entry[3] === 'function'))
    assert.ok(calls.slots.some((entry) => entry[0] === 'register' && entry[1] === 'conversation.input.overlay' && entry[2] === 'kt-rewind-visibility'))
    assert.ok(calls.slots.some((entry) => entry[0] === 'register' && entry[1] === 'conversation.chat.user-actions' && entry[2] === 'kt-rewind'))
    assert.ok(calls.slots.some((entry) => entry[0] === 'register' && entry[1] === 'conversation.chat.assistant-actions' && entry[2] === 'kt-rewind'))
    for (const id of ['kt-rewind-handoff', 'kt-rewind-protect', 'kt-rewind-archive', 'kt-rewind-trash']) {
      assert.ok(calls.slots.some((entry) => entry[0] === 'register' && entry[1] === 'sidebar.workspaces.session.menu.item' && entry[2] === id), id)
    }
    assert.ok(calls.slots.some((entry) => entry[0] === 'register' && entry[1] === 'settings.section' && entry[2] === 'kt-rewind-tidy'))
    assert.deepEqual(calls.injects, [['remote.ktRewind']])
    assert.equal(calls.mounts.length, 1)
    assert.equal(calls.mounts[0].package, 'dsh-kt-rewind')
    assert.deepEqual(calls.mounts[0].descriptors.map((item) => item.namespace + '/' + item.method), [
      'ktRewind/listCheckpoints',
      'ktRewind/rewindTo',
      'ktRewind/retryTurn',
      'ktRewind/deleteMessage',
      'ktRewind/deleteTurn',
      'ktRewind/withdrawMessage',
      'ktRewind/undo',
      'ktRewind/handoffSession',
      'ktRewind/handoffOptions',
      'ktRewind/handoffSessionWithOptions',
      'ktRewind/tidyGet',
      'ktRewind/tidySavePolicy',
      'ktRewind/tidyCall',
    ])
  } finally {
    delete globalThis.window
  }
})
