#!/usr/bin/env node
// Stop: don't let Claude finish while backend code it edited this session has no later review.
//   any prod code        → code-reviewer
//   security-ish paths   → + security-reviewer
//   data-access paths    → + database-reviewer
// Exit 2 = keep going; stderr tells Claude which reviewers to run on which files.
// Skips: trivial diffs (< MIN_LINES changed), tests/docs-only, BE_REVIEW_GATE=off, and a second block in a row (stop_hook_active).
// ponytail: reads the main transcript only — edits made via Bash (sed) or inside subagents aren't seen; path regexes approximate "sensitive".
import { readFileSync, existsSync } from 'node:fs'

const MIN_LINES = 10
const input = JSON.parse(readFileSync(0, 'utf8') || '{}')
if (process.env.BE_REVIEW_GATE === 'off' || input.stop_hook_active || !input.transcript_path || !existsSync(input.transcript_path)) process.exit(0)

const CODE = /\.(ts|mts|cts|js|mjs|cjs|java|kt|go|sql|prisma)$|Mapper\.xml$/
const NOT_PROD = /(\.(test|spec|e2e-spec)\.[cm]?[jt]s$|_test\.go$|(Test|Tests|IT)\.(java|kt)$|\/(test|tests|__tests__|testdata|fixtures)\/|\/\.claude\/)/
const SECURITY = /(auth|security|guard|jwt|oauth|token|session|password|passwd|crypto|secret|permission|polic|acl|rbac|upload|webhook|payment|billing|controller|handler|filter|middleware|interceptor|routes?\b)/i
const DATA = /(migrations?\/|db\/migration|\.sql$|\.prisma$|repositor|Mapper\.xml$|\.entity\.ts$|\/(dao|store|query|queries)\/|schema)/i

const REVIEWERS = {
  'code-reviewer': () => true,
  'security-reviewer': (f) => SECURITY.test(f),
  'database-reviewer': (f) => DATA.test(f),
}
const lines = (s) => (typeof s === 'string' && s.length ? s.split('\n').length : 0)

// Walk the transcript in order: remember, per file, the last edit position + changed-line estimate, and per reviewer, the last run position.
const edits = new Map() // file -> { at, size }
const lastRun = {}      // reviewer -> at
let at = 0
for (const raw of readFileSync(input.transcript_path, 'utf8').split('\n')) {
  if (!raw) continue
  let entry
  try { entry = JSON.parse(raw) } catch { continue }
  if (entry.type !== 'assistant' || entry.isSidechain || !Array.isArray(entry.message?.content)) continue
  for (const c of entry.message.content) {
    if (c?.type !== 'tool_use') continue
    at++
    const i = c.input ?? {}
    if (['Edit', 'Write', 'MultiEdit'].includes(c.name) && typeof i.file_path === 'string') {
      const f = i.file_path.replace(/\\/g, '/')
      if (!CODE.test(f) || NOT_PROD.test(f)) continue
      const size = c.name === 'Write' ? lines(i.content)
        : c.name === 'MultiEdit' ? (i.edits ?? []).reduce((n, e) => n + Math.max(lines(e.old_string), lines(e.new_string)), 0)
        : Math.max(lines(i.old_string), lines(i.new_string))
      edits.set(f, { at, size: (edits.get(f)?.size ?? 0) + size })
    } else if ((c.name === 'Agent' || c.name === 'Task') && typeof i.subagent_type === 'string') {
      const name = i.subagent_type.split(':').pop() // plugin-prefixed names like "ecc:code-reviewer"
      if (name in REVIEWERS) lastRun[name] = at
    }
  }
}

const total = [...edits.values()].reduce((n, e) => n + e.size, 0)
if (!edits.size || total < MIN_LINES) process.exit(0)

const missing = []
for (const [reviewer, applies] of Object.entries(REVIEWERS)) {
  const files = [...edits].filter(([f, e]) => applies(f) && e.at > (lastRun[reviewer] ?? 0)).map(([f]) => f)
  if (files.length) missing.push({ reviewer, files })
}
if (!missing.length) process.exit(0)

const msg = missing.map(({ reviewer, files }) => `- \`${reviewer}\` on: ${files.slice(0, 15).join(', ')}${files.length > 15 ? ` (+${files.length - 15} more)` : ''}`)
process.stderr.write(
  `Review gate: you changed ~${total} lines of backend code without a review after the last edit. Before finishing, run these agents (in parallel), passing the changed files and task context:\n${msg.join('\n')}\n` +
  `Fix CRITICAL/HIGH findings (or say why not), re-run verification, then report what the reviewers found. (rules/common/agent-workflow.md; disable with BE_REVIEW_GATE=off)\n`,
)
process.exit(2)
