#!/usr/bin/env node
// PreToolUse (Edit|Write|MultiEdit): block edits to secrets, lockfiles, installed/build output,
// generated code, and migrations that already exist on the default branch.
// Exit 2 = blocked; stderr is shown to Claude with the reason.
// ponytail: guards the edit tools only — a Bash command (`echo X >> .env`) can still write; guard-bash.mjs covers destructive commands, not file writes.
import { readFileSync, existsSync, openSync, readSync, closeSync } from 'node:fs'
import { basename, dirname, relative } from 'node:path'
import { spawnSync } from 'node:child_process'

const input = JSON.parse(readFileSync(0, 'utf8') || '{}')
const file = input.tool_input?.file_path
if (!file) process.exit(0)
const name = basename(file)
const p = file.replace(/\\/g, '/')

const ENV_TEMPLATE = /^\.env\.(example|sample|template)$/
const LOCKFILES = new Set([
  'pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'bun.lock', 'bun.lockb', 'npm-shrinkwrap.json',
  'go.sum', 'gradle.lockfile', 'buildscript-gradle.lockfile',
])
// Flyway db/migration/V1__x.sql, prisma/migrations/<ts>/migration.sql, goose/golang-migrate/TypeORM `migrations/` dirs
const MIGRATION = /(^|\/)(db\/migration|migrations?)\/.+\.(sql|ts|js|go|java|kt|xml|ya?ml)$/

function firstBytes(f, n = 512) {
  const fd = openSync(f, 'r')
  try { const b = Buffer.alloc(n); return b.toString('utf8', 0, readSync(fd, b, 0, n, 0)) } finally { closeSync(fd) }
}

// Exists on the default branch (origin/HEAD, else HEAD) → treat as applied somewhere.
// ponytail: "committed upstream" approximates "applied"; a migration only on your feature branch stays editable.
function onDefaultBranch(f) {
  const git = (args) => spawnSync('git', args, { cwd: dirname(f), encoding: 'utf8' })
  const top = git(['rev-parse', '--show-toplevel'])
  if (top.status !== 0) return false
  const rel = relative(top.stdout.trim(), f).replace(/\\/g, '/')
  const ref = git(['rev-parse', '--verify', '-q', 'origin/HEAD']).status === 0 ? 'origin/HEAD' : 'HEAD'
  return git(['cat-file', '-e', `${ref}:${rel}`]).status === 0
}

let reason = null
if (/^\.env(\..+)?$/.test(name) && !ENV_TEMPLATE.test(name)) {
  reason = `${name} holds secrets. Don't edit it — tell the user which variable to set, or update .env.example instead.`
} else if (LOCKFILES.has(name)) {
  reason = `${name} is generated. Change the manifest (package.json / go.mod / build.gradle) and ask the user to run the install/tidy command.`
} else if (/\/(node_modules|vendor|target)\//.test(p)) {
  reason = 'node_modules/, vendor/ and target/ hold installed or built code. Fix it in project source (or use a patch tool / go mod replace).'
} else if (existsSync(file) && /^\/\/ Code generated .* DO NOT EDIT\.$/m.test(firstBytes(file))) {
  reason = `${name} is generated (sqlc / protoc / mockgen …). Change the source (.sql query, .proto, interface) and regenerate.`
} else if (MIGRATION.test(p) && existsSync(file) && onDefaultBranch(file)) {
  reason = `${name} is a migration already on the default branch, so it may be applied in some environment. Never edit applied migrations — create a NEW migration. If you're sure it was never applied anywhere, ask the user to edit it.`
}

if (reason) {
  process.stderr.write(`Blocked: ${reason}\n`)
  process.exit(2)
}
