#!/usr/bin/env node
// Copy ONLY the non-secret provider rows (llm-pi-ai, agent-default-model) from the
// existing desktop profile's cordis.patch.yml into the isolated test profile's
// cordis.patch.yml. It never opens ~/.dsh/.credentials.yaml and refuses to copy
// anything that looks like a literal secret. No values are printed.
//
// usage: provider-config.mjs --desktop-patch <file> --profile-patch <file>
//                            [--dry-run] [--refresh]

import fs from 'node:fs'

const MARK_START = '# >>> kt-rewind-test provider config (managed by scripts/create-test-profile.sh) >>>'
const MARK_END = '# <<< kt-rewind-test provider config <<<'
const WANTED = ['llm-pi-ai', 'agent-default-model']
// Literal credentials must never travel through this copy. References such as
// `apiKeyEnv: MAGPIE_GATEWAY_KEY` are names, not values, and are allowed.
const SECRET_RE = /(sk-[A-Za-z0-9_-]{16,}|\bBearer\s+\S+|(?:^|\s)apiKey:\s*\S+)/

function parseArgs(argv) {
  const out = { dryRun: false, refresh: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--desktop-patch') out.desktopPatch = argv[++i]
    else if (a === '--profile-patch') out.profilePatch = argv[++i]
    else if (a === '--dry-run') out.dryRun = true
    else if (a === '--refresh') out.refresh = true
    else {
      console.error(`provider-config: unknown argument ${a}`)
      process.exit(2)
    }
  }
  if (!out.desktopPatch || !out.profilePatch) {
    console.error('usage: provider-config.mjs --desktop-patch <file> --profile-patch <file> [--dry-run] [--refresh]')
    process.exit(2)
  }
  return out
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Return one top-level `- id: <id>` block (column-0 sequence entry), or null. */
function extractBlock(lines, id) {
  const startRe = new RegExp(`^- id:\\s*${escapeRe(id)}(\\s|$|#)`)
  let start = -1
  for (let i = 0; i < lines.length; i++) {
    if (startRe.test(lines[i])) {
      start = i
      break
    }
  }
  if (start === -1) return null
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]
    if (/^- /.test(line)) {
      end = i
      break
    }
    if (line.length > 0 && !/^\s/.test(line) && !line.startsWith('#')) {
      end = i
      break
    }
  }
  while (end > start && (lines[end - 1].trim() === '' || lines[end - 1].startsWith('#'))) end--
  return lines.slice(start, end).join('\n')
}

function main() {
  const args = parseArgs(process.argv.slice(2))

  let desktopText
  try {
    desktopText = fs.readFileSync(args.desktopPatch, 'utf8')
  } catch (error) {
    console.error(`provider-config: cannot read desktop patch (${args.desktopPatch}): ${error.code ?? error.message}`)
    process.exit(3)
  }
  const desktopLines = desktopText.split('\n')
  const blocks = []
  for (const id of WANTED) {
    const block = extractBlock(desktopLines, id)
    if (block === null) {
      console.error(`provider-config: top-level row "${id}" not found in ${args.desktopPatch}; nothing copied`)
      process.exit(4)
    }
    if (SECRET_RE.test(block)) {
      console.error(`provider-config: refusing to copy row "${id}": it contains secret-like literal content; move it to .credentials.yaml first`)
      process.exit(5)
    }
    blocks.push(block)
  }
  const section = [MARK_START, ...blocks, MARK_END].join('\n')

  let current = ''
  try {
    current = fs.readFileSync(args.profilePatch, 'utf8')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const hasMarkers = current.includes(MARK_START) && current.includes(MARK_END)
  const nonCommentLines = current
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))
  const isDefaultTemplate = nonCommentLines.length === 0 || (nonCommentLines.length === 1 && nonCommentLines[0] === '[]')

  let next
  let action
  if (hasMarkers) {
    if (!args.refresh) {
      console.log(`provider-config: managed block already present in ${args.profilePatch}; keeping it (pass --refresh-provider to regenerate)`)
      return
    }
    const before = current.slice(0, current.indexOf(MARK_START))
    const after = current.slice(current.indexOf(MARK_END) + MARK_END.length)
    next = `${before}${section}${after}`
    action = 'refresh'
  } else if (isDefaultTemplate) {
    next = [
      '# KT Rewind isolated test profile — provider rows copied from the desktop profile (read-only).',
      '# No secret values live here: keys stay in the shared $DSH_HOME/.credentials.yaml refs.',
      section,
      '',
    ].join('\n')
    action = 'write'
  } else {
    if (nonCommentLines[0].startsWith('[')) {
      console.error(`provider-config: ${args.profilePatch} is a non-empty flow sequence; append the rows manually or reset the file to [] first`)
      process.exit(6)
    }
    const sep = current.endsWith('\n') ? '' : '\n'
    next = `${current}${sep}\n${section}\n`
    action = 'append'
  }

  const lineCount = blocks.join('\n').split('\n').length
  if (args.dryRun) {
    console.log(`provider-config: dry-run — would ${action} ${lineCount} non-secret lines (${WANTED.join(', ')}) into ${args.profilePatch}`)
    return
  }
  fs.writeFileSync(args.profilePatch, next, { mode: 0o600 })
  const past = { write: 'wrote', append: 'appended', refresh: 'refreshed' }[action]
  console.log(`provider-config: ${past} ${lineCount} non-secret lines (${WANTED.join(', ')}) in ${args.profilePatch}`)
}

main()
