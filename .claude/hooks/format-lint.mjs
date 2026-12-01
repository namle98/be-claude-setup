#!/usr/bin/env node
// PostToolUse (Edit|Write|MultiEdit): format + lint the ONE file Claude just changed, with whatever the project has.
//   TS/JS:  Biome, else (oxfmt | Prettier) + (oxlint and/or ESLint) from node_modules/.bin
//   Go:     gofmt (or goimports) + golangci-lint --fast-only on the file's package
//   Java:   google-java-format · Kotlin: ktlint     (on PATH; no Maven/Gradle per edit — too slow, verification-loop runs the build)
// Nothing installed → no-op. Lint errors exit 2 so Claude sees and fixes them. Node-only → macOS, Linux, Windows.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, extname, delimiter, relative } from 'node:path'

const TS_FORMAT_EXT = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts', '.css', '.json', '.md', '.html', '.yaml', '.yml'])
const TS_LINT_EXT = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts'])
const isWin = process.platform === 'win32'

const input = JSON.parse(readFileSync(0, 'utf8') || '{}')
const file = input.tool_input?.file_path
const ext = file ? extname(file) : ''
if (!file || !existsSync(file) || /[\\/](node_modules|vendor|target)[\\/]/.test(file)) process.exit(0)

// Nearest <dir>/<rel> walking up from the file (handles monorepos / nested modules).
function findUp(rel) {
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    if (existsSync(join(dir, rel))) return dir
    if (dirname(dir) === dir) return null
  }
}
function nodeBin(tool) {
  const dir = findUp(join('node_modules', '.bin', isWin ? `${tool}.cmd` : tool))
  return dir && { bin: join(dir, 'node_modules', '.bin', isWin ? `${tool}.cmd` : tool), cwd: dir }
}
function pathBin(tool, cwd) {
  const dirs = (process.env.PATH ?? '').split(delimiter)
  if (process.env.GOPATH || process.env.HOME) dirs.push(join(process.env.GOPATH ?? join(process.env.HOME ?? '', 'go'), 'bin'))
  for (const d of dirs) {
    for (const e of isWin ? ['.exe', '.cmd', '.bat'] : ['']) {
      const bin = join(d, tool + e)
      if (d && existsSync(bin)) return { bin, cwd }
    }
  }
  return null
}
function run(found, args, timeout = 30_000) {
  const shell = isWin && /\.(cmd|bat)$/i.test(found.bin) // .cmd shims need a shell on Windows
  const r = spawnSync(shell ? `"${found.bin}"` : found.bin, shell ? args.map((a) => `"${a}"`) : args, {
    cwd: found.cwd, encoding: 'utf8', timeout, shell,
  })
  return { code: r.status ?? 1, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() }
}

const problems = []
const warnings = []

if (ext === '.go') {
  const mod = findUp('go.mod') ?? dirname(file)
  const fmt = pathBin('goimports', mod) ?? pathBin('gofmt', mod)
  if (fmt) {
    const r = run(fmt, ['-w', file])
    if (r.code !== 0) problems.push(`${fmt.bin.includes('goimports') ? 'goimports' : 'gofmt'}:\n${r.out}`) // syntax errors land here
  }
  const lint = pathBin('golangci-lint', mod)
  if (lint && existsSync(join(mod, 'go.mod'))) {
    const pkg = `./${relative(mod, dirname(file)).replace(/\\/g, '/')}`.replace(/\/$/, '') || '.'
    const r = run(lint, ['run', '--fast-only', pkg], 60_000)
    if (r.code === 1) problems.push(`golangci-lint (${pkg}):\n${r.out}`) // 1 = issues found
    else if (r.code !== 0) warnings.push(`golangci-lint failed to run (config/toolchain, not necessarily your edit):\n${r.out.split('\n').slice(0, 6).join('\n')}`)
  }
} else if (ext === '.java') {
  const gjf = pathBin('google-java-format', dirname(file))
  if (gjf) {
    const r = run(gjf, ['--replace', file])
    if (r.code !== 0) problems.push(`google-java-format:\n${r.out}`)
  }
} else if (ext === '.kt' || ext === '.kts') {
  const kt = pathBin('ktlint', dirname(file))
  if (kt) {
    const r = run(kt, ['-F', file])
    if (r.code !== 0) problems.push(`ktlint:\n${r.out}`)
  }
} else if (TS_FORMAT_EXT.has(ext)) {
  const biome = nodeBin('biome')
  if (biome) {
    const r = run(biome, ['check', '--write', '--no-errors-on-unmatched', file])
    if (r.code !== 0) problems.push(`biome:\n${r.out}`)
  } else {
    // Formatter: oxfmt (Oxc) wins over Prettier when both are installed (mid-migration projects).
    const oxfmt = nodeBin('oxfmt')
    const prettier = !oxfmt && nodeBin('prettier')
    if (oxfmt) {
      const r = run(oxfmt, ['--write', '--no-error-on-unmatched-pattern', file])
      if (r.code !== 0) problems.push(`oxfmt:\n${r.out}`)
    } else if (prettier) {
      const r = run(prettier, ['--write', '--log-level', 'warn', file])
      if (r.code !== 0) problems.push(`prettier:\n${r.out}`)
    }
    const oxlint = TS_LINT_EXT.has(ext) && nodeBin('oxlint')
    if (oxlint) {
      const r = run(oxlint, ['--fix', '--quiet', file])
      if (r.code !== 0) problems.push(`oxlint:\n${r.out}`)
    }
    const eslint = TS_LINT_EXT.has(ext) && nodeBin('eslint')
    if (eslint) {
      const r = run(eslint, ['--fix', '--no-warn-ignored', file])
      if (r.code === 1) problems.push(`eslint:\n${r.out}`) // 1 = lint errors → Claude fixes
      else if (r.code !== 0) warnings.push(`eslint crashed (config/deps broken, not your edit):\n${r.out.split('\n').slice(0, 6).join('\n')}`)
    }
  }
}

if (problems.length) {
  process.stderr.write(`Fix these in ${file}:\n${problems.join('\n\n').slice(0, 4000)}\n`)
  process.exit(2)
}
if (warnings.length) {
  process.stderr.write(`${warnings.join('\n')}\n`) // exit 1 = shown to the user, Claude not blocked
  process.exit(1)
}
