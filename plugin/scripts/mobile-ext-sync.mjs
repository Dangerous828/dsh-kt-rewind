#!/usr/bin/env node
// 将仓库内的移动端扩展产物同步到 AI-HUB 本地开发目录 ~/.dsh/extension-dev/dsh-kt-rewind.mobile/
// 用法：node scripts/mobile-ext-sync.mjs [--once]
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const srcDir = path.join(root, 'extensions', 'mobile')
const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const slug = 'dsh-kt-rewind.mobile'
const dstDir = path.join(dshHome, 'extension-dev', slug)

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true })
  const expected = new Set()
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue
    const s = path.join(src, entry.name)
    const d = path.join(dst, entry.name)
    if (entry.isDirectory()) {
      expected.add(entry.name)
      copyDir(s, d)
    } else if (entry.isFile()) {
      expected.add(entry.name)
      fs.writeFileSync(d, fs.readFileSync(s))
    }
  }
  for (const entry of fs.readdirSync(dst, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue
    if (!expected.has(entry.name)) fs.rmSync(path.join(dst, entry.name), { recursive: true, force: true })
  }
}

function runOnce() {
  try {
    copyDir(srcDir, dstDir)
    console.log(`[kt-mobile-sync] synced ${srcDir} -> ${dstDir}`)
  } catch (err) {
    console.error(`[kt-mobile-sync] sync failed: ${err && err.message ? err.message : err}`)
  }
}

runOnce()
if (!process.argv.includes('--once')) {
  let timer = null
  fs.watch(srcDir, { recursive: true }, () => {
    clearTimeout(timer)
    timer = setTimeout(runOnce, 200)
  })
  console.log('[kt-mobile-sync] watching for changes (Ctrl-C to stop)...')
}
