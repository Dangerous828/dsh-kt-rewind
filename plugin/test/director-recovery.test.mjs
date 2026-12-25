// test/director-recovery.test.mjs — 导演模式现场恢复卡（已并入 KT Rewind）。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  DIRECTOR_CARD_SOURCE_KIND,
  buildDirectorRecoveryCard,
  findDirectorProjectInText,
  installDirectorRecovery,
} from '../lib/director-recovery.mjs'

function makeProject() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dir-rec-'))
  fs.mkdirSync(path.join(root, '.short-drama/director/jobs'), { recursive: true })
  fs.mkdirSync(path.join(root, '.short-drama/production/jobs'), { recursive: true })
  fs.mkdirSync(path.join(root, '.short-drama/production/confirmations'), { recursive: true })
  fs.mkdirSync(path.join(root, '剧集/EP001'), { recursive: true })
  fs.writeFileSync(path.join(root, 'short-drama.json'), JSON.stringify({ pipeline_mode: 'director-v2' }))
  fs.writeFileSync(path.join(root, '剧集/EP001/导演计划.json'), JSON.stringify({ title: '雨夜母带', episode: 'EP001' }))
  fs.writeFileSync(path.join(root, '.short-drama/director/compiled.lock.json'), JSON.stringify({
    stage: 'keyframes', plan_sha256: 'abcdef1234567890', plan_path: '剧集/EP001/导演计划.json',
  }))
  fs.writeFileSync(path.join(root, '.short-drama/director/registry.json'), JSON.stringify({
    'KF-S1-START': { path: 'a.png' },
  }))
  fs.writeFileSync(path.join(root, '.short-drama/director/jobs/S1.json'), JSON.stringify({ job_id: 'dm-ep001-s1-test' }))
  fs.writeFileSync(path.join(root, '.short-drama/production/jobs/key123.json'), JSON.stringify({ job_id: 'dm-ep001-s1-test' }))
  // A real-looking confirmation code in the receipt must never leak into the recovery card.
  fs.writeFileSync(path.join(root, '.short-drama/production/confirmations/key123.json'), JSON.stringify({
    confirmation: 'CONFIRM dm-ep001-s1-test c7dcb7985af2',
    user_event: { verified: true },
  }))
  return root
}

test('recovery card reads live disk state, uses new shot-length rules, and never emits confirmation codes', () => {
  const root = makeProject()
  try {
    const card = buildDirectorRecoveryCard(root)
    assert.match(card, /雨夜母带/)
    assert.match(card, /keyframes/)
    assert.match(card, /KF-S1-START/)
    assert.match(card, /回执已核验通过，可执行 run/)
    assert.match(card, /5–8s（124\/141\/158\/175\/192 帧合法档）整条采用/)
    assert.match(card, /coverage_kind=long_take（单窗 ≤243 帧\/10\.125s/)
    assert.match(card, /multishot（≥2 窗/)
    assert.match(card, /实交须 >362 帧/)
    assert.match(card, /seam_review\.py/)
    assert.doesNotMatch(card, /拆短覆盖镜（0\.8–3\.0s/)
    assert.doesNotMatch(card, /CONFIRM\s+\S+\s+[0-9a-f]{6,}/i)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('recovery card distinguishes confirmation_mode off vs code', () => {
  const root = makeProject()
  try {
    // default (no confirmation_mode field) follows local-GPU default = off
    const cardOff = buildDirectorRecoveryCard(root)
    assert.match(cardOff, /confirmation_mode=off，prepare 后直接 run/)
    assert.doesNotMatch(cardOff, /confirm 必须等用户在本会话亲手发完整确认码/)

    fs.writeFileSync(path.join(root, 'short-drama.json'), JSON.stringify({
      pipeline_mode: 'director-v2', confirmation_mode: 'code',
    }))
    const cardCode = buildDirectorRecoveryCard(root)
    assert.match(cardCode, /confirm 必须等用户在本会话亲手发完整确认码/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('findDirectorProjectInText locates project from --project flag and rejects non-projects', () => {
  const root = makeProject()
  try {
    assert.equal(findDirectorProjectInText(`python3 production_tool.py prepare --project "${root}" --job a.json`), root)
    assert.equal(findDirectorProjectInText('echo hello'), undefined)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('installDirectorRecovery wires systemPrompt + project tracker + compaction append with dedup', async () => {
  const root = makeProject()
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kt-data-'))
  const listeners = []
  const sections = []
  const appended = []
  const live = { directorRecoveryEnabled: true }
  const ctx = {
    on(name, fn, opts) {
      listeners.push({ name, fn, opts })
      return () => {}
    },
    get(name) {
      if (name === 'systemPrompt') return { section(def) { sections.push(def) } }
      if (name === 'sessions') return { flush() { return Promise.resolve() } }
      return undefined
    },
  }
  try {
    const installed = installDirectorRecovery({ ctx, getLive: () => live, dataDirOf: () => dataDir })
    assert.equal(sections.length, 1)
    assert.equal(sections[0].name, 'director:live-state-card')
    assert.equal(installed.stateDir, path.join(dataDir, 'director-recovery'))

    const session = {
      id: 'sess-test-1',
      header: { cwd: '/tmp/not-a-project' },
      append(type, data, opts) { appended.push({ type, data, opts }) },
    }
    // Before any project-bound tool call, no card is injected.
    assert.equal(sections[0].text({ agent: { session } }), '')

    const preExec = listeners.filter(l => l.name === 'tools/pre-execute')
    assert.equal(preExec.length, 1)
    for (const l of preExec) {
      await l.fn({ name: 'bash', arguments: { command: `python3 PT prepare --project ${root} --job x` }, agent: { id: 'a1', session } }, async () => ({ kind: 'allow' }))
    }
    const liveText = sections[0].text({ agent: { session } })
    assert.match(liveText, /雨夜母带/)
    assert.match(liveText, /导演模式/)
    assert.match(liveText, /multishot/)
    assert.ok(fs.existsSync(path.join(dataDir, 'director-recovery', 'session-roots.json')))

    const se = listeners.find(l => l.name === 'session/event')
    assert.ok(se, 'session/event listener registered')
    const ev = { type: 'compaction/end', seq: 50, data: { compactionId: 'comp-1' } }
    se.fn(session, ev)
    se.fn(session, ev) // duplicate delivery must deduplicate
    await new Promise(r => setTimeout(r, 180))
    assert.equal(appended.length, 1)
    assert.equal(appended[0].type, 'user/message')
    assert.equal(appended[0].data.role, 'user')
    assert.equal(appended[0].data.source.kind, DIRECTOR_CARD_SOURCE_KIND)
    assert.match(appended[0].data.content[0].text, /雨夜母带/)
    assert.doesNotMatch(appended[0].data.content[0].text, /CONFIRM\s+\S+\s+[0-9a-f]{6,}/i)
    assert.deepEqual(appended[0].opts, { surfaceOp: 'append', sourceEventSeqs: [50] })

    // Live toggle off: card disappears and no new compaction append happens.
    live.directorRecoveryEnabled = false
    assert.equal(sections[0].text({ agent: { session } }), '')
    se.fn(session, { type: 'compaction/end', seq: 60, data: { compactionId: 'comp-2' } })
    await new Promise(r => setTimeout(r, 150))
    assert.equal(appended.length, 1)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

// Hot reload (disable -> enable) must not leak the old section: the host keeps
// one live registration per name and disposal is what reveals the next one.
function makeRegistryCtx() {
  const live = new Map()
  const listenerDisposers = []
  const ctx = {
    on() {
      const disposer = Object.assign(() => { disposer.calls += 1 }, { calls: 0 })
      listenerDisposers.push(disposer)
      return disposer
    },
    get(name) {
      if (name !== 'systemPrompt') return undefined
      return {
        section(def) {
          if (!live.has(def.name)) live.set(def.name, [])
          live.get(def.name).push(def)
          return () => {
            const rows = live.get(def.name) || []
            const at = rows.indexOf(def)
            if (at >= 0) rows.splice(at, 1)
            if (rows.length === 0) live.delete(def.name)
          }
        },
      }
    },
  }
  return { ctx, live, listenerDisposers }
}

test('installDirectorRecovery returns a dispose that unregisters the systemPrompt section and listeners', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kt-data-'))
  const { ctx, live, listenerDisposers } = makeRegistryCtx()
  const liveConfig = { directorRecoveryEnabled: true }
  try {
    const installed = installDirectorRecovery({ ctx, getLive: () => liveConfig, dataDirOf: () => dataDir })
    assert.equal(live.get('director:live-state-card')?.length, 1, 'one section registered after install')
    assert.ok(listenerDisposers.length >= 2, 'listeners registered through ctx.on')
    assert.equal(typeof installed.dispose, 'function', 'install returns a dispose for the plugin effect')

    installed.dispose()
    assert.equal(live.get('director:live-state-card'), undefined, 'section removed on dispose')
    for (const disposer of listenerDisposers) assert.equal(disposer.calls, 1, 'listener disposer called once')
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})

test('install -> dispose -> install leaves exactly one live section under the same name', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kt-data-'))
  const { ctx, live } = makeRegistryCtx()
  const liveConfig = { directorRecoveryEnabled: true }
  try {
    const first = installDirectorRecovery({ ctx, getLive: () => liveConfig, dataDirOf: () => dataDir })
    assert.equal(live.get('director:live-state-card').length, 1)
    first.dispose()
    assert.equal(live.get('director:live-state-card'), undefined, 'old registration retired')

    const second = installDirectorRecovery({ ctx, getLive: () => liveConfig, dataDirOf: () => dataDir })
    assert.equal(live.get('director:live-state-card').length, 1, 'no duplicate same-name section after hot reload')
    assert.notEqual(live.get('director:live-state-card')[0], undefined)
    second.dispose()
    assert.equal(live.get('director:live-state-card'), undefined)
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})
