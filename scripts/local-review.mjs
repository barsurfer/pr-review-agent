#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const BUNDLE = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'pr-review-agent.cjs')
const LOG_TAIL_CHARS = 4_000_000

// Codex needs the login under the user profile and the OS basics; everything else from the shell is left out so stray agent settings cannot leak in.
const PASSTHROUGH_ENV = new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
  'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'USERNAME', 'USER', 'LANG', 'LC_ALL', 'SHELL',
  'CODEX_HOME', 'CODEX_CLI_PATH', 'CLI_CALL_TIMEOUT_SECONDS', 'CLI_IDLE_TIMEOUT_SECONDS',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS',
])

export class UsageError extends Error {}

const git = (repo, args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 1024 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })

const gitOk = (repo, args) => {
  try { return git(repo, args).trim() } catch { return null }
}

const reviewModel = (values, env) => values.model || env.REVIEW_MODEL || env.CLAUDE_MODEL || ''
const judgeModel = (values, env) => values['judge-model'] || env.JUDGE_MODEL || env.JUDGING_MODEL || ''

export function assertModels(values, env = process.env) {
  if (!reviewModel(values, env) || !judgeModel(values, env)) {
    throw new UsageError('codex-cli needs an explicit reviewer and judge model (--model / --judge-model)')
  }
}

export function assertCleanTree(repo) {
  if (gitOk(repo, ['rev-parse', '--is-inside-work-tree']) !== 'true') throw new UsageError(`${repo} is not a git work tree`)
  if (git(repo, ['status', '--porcelain', '--untracked-files=no']).trim()) throw new UsageError(`uncommitted changes in ${repo}: commit or stash them first`)
}

export function resolveBase(repo, requested) {
  if (requested) {
    if (!gitOk(repo, ['rev-parse', '--verify', '-q', `${requested}^{commit}`])) throw new UsageError(`base ref "${requested}" does not resolve`)
    return requested
  }
  const found = ['origin/HEAD', 'main', 'master'].find(ref => gitOk(repo, ['rev-parse', '--verify', '-q', `${ref}^{commit}`]))
  if (!found) throw new UsageError('no base found (tried origin/HEAD, main, master): pass --base')
  return found
}

// Explicit flags because user git config (diff.noprefix, mnemonicPrefix, quotePath) would otherwise change the format the agent parses.
export const diffArgs = range => ['-c', 'core.quotePath=false', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', '-M', range]

export function prepareInputs({ repo, base, outDir }) {
  assertCleanTree(repo)
  const baseRef = resolveBase(repo, base)
  const mergeBase = gitOk(repo, ['merge-base', baseRef, 'HEAD'])
  if (!mergeBase) throw new UsageError(`no merge base between ${baseRef} and HEAD`)
  const head = git(repo, ['rev-parse', 'HEAD']).trim()
  const diff = git(repo, diffArgs(`${mergeBase}..HEAD`))
  mkdirSync(outDir, { recursive: true })
  const diffPath = join(outDir, 'diff.patch')
  const prJsonPath = join(outDir, 'pr.json')
  writeFileSync(diffPath, diff)
  const messages = git(repo, ['log', '--format=%B', `${mergeBase}..HEAD`]).trim()
  const pr = {
    repo: resolve(repo),
    nwo: `local/${basename(resolve(repo))}`,
    pr_number: 1,
    title: git(repo, ['log', '-1', '--format=%s']).trim(),
    body: messages,
    base: mergeBase,
    head,
  }
  writeFileSync(prJsonPath, JSON.stringify(pr, null, 2) + '\n')
  return { diff, diffPath, prJsonPath, pr, baseRef }
}

export function buildAgentEnv({ values, repo, outDir, inputs, source = process.env }) {
  const env = {}
  for (const [key, value] of Object.entries(source)) if (PASSTHROUGH_ENV.has(key.toUpperCase())) env[key] = value
  const lenses = (values.lenses ?? '').trim()
  Object.assign(env, {
    VCS_PROVIDER: 'reviewbench',
    LLM_PROVIDER: 'codex-cli',
    CLI_REPO_DIR: resolve(repo),
    CLI_NETWORK_CANARY: String(!values['no-canary']),
    REVIEW_MODEL: reviewModel(values, source),
    JUDGE_MODEL: judgeModel(values, source),
    MODEL_CONTEXT_TOKENS: '1000000',
    BENCHMARK_DEADLINE_SECONDS: '7200',
    ENABLE_PROMPT_CACHE: 'false',
    ENABLE_BUNDLED_REVIEW: 'false',
    ENABLE_INLINE_REVIEWS: 'false',
    ENABLE_HIGH_IMPACT: 'false',
    ENABLE_BENCHMARK_COUNTERPART_ROWS: 'false',
    ENABLE_FIRST_PASS_SITES: 'false',
    ENABLE_BREADTH_REVIEW: String(!!values.breadth),
    BREADTH_MIN_FILES: '1',
    BREADTH_MIN_UNTOUCHED: '0',
    ENABLE_SECOND_LOOK: String(!!values['second-look']),
    ENABLE_LENSES: String(!!lenses),
    LENSES: lenses,
    ENABLE_NITPICKS: 'true',
    ENABLE_JUDGE_KEEP_MINOR: 'true',
    ENABLE_JUDGE_KEEP_UNVERIFIED: 'true',
    ENABLE_JUDGE_FILE_CONTEXT: 'false',
    ENABLE_JUDGE_KEEP_TEST_GAPS: 'true',
    ENABLE_LINE_NUMBERS: 'true',
    RB_AGENT: 'pr-review-agent',
    RB_REPO: resolve(repo),
    RB_DIFF: inputs.diffPath,
    RB_PR_JSON: inputs.prJsonPath,
    RB_OUT: join(outDir, 'findings.json'),
    RB_NWO: inputs.pr.nwo,
    RB_PR_NUMBER: String(inputs.pr.pr_number),
    RB_BASE: inputs.pr.base,
    RB_HEAD: inputs.pr.head,
  })
  if (values.debug) env.CLI_DEBUG_DIR = join(outDir, 'codex-debug')
  if (values.effort) env.REVIEW_EFFORT = values.effort
  if (values['judge-effort']) env.JUDGE_EFFORT = values['judge-effort']
  return env
}

export function renderFindings(report, { baseRef, head, diffOnly = false }) {
  const findings = report?.findings ?? []
  const lines = [`# Local review: ${baseRef}..${head.slice(0, 12)}`, '']
  if (diffOnly) lines.push('Sandbox unavailable: the model could not open repo files; it saw the diff and changed-file context only.', '')
  if (!findings.length) return [...lines, 'No findings.', ''].join('\n')
  lines.push(`${findings.length} finding${findings.length === 1 ? '' : 's'}`, '')
  findings.forEach((f, i) => {
    const where = f.end_line && f.end_line !== f.start_line ? `${f.start_line}-${f.end_line}` : `${f.start_line}`
    lines.push(`## ${i + 1}. ${f.file}:${where}`, '', f.message, '')
    if (f.proposal) lines.push(`Proposed fix: ${f.proposal}`, '')
  })
  return lines.join('\n')
}

function runAgent(env, cwd) {
  return new Promise((resolveRun, reject) => {
    let tail = ''
    const child = spawn(process.execPath, [BUNDLE, '--benchmark'], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    const forward = chunk => {
      process.stderr.write(chunk)
      tail = (tail + chunk.toString()).slice(-LOG_TAIL_CHARS)
    }
    child.stdout.on('data', forward)
    child.stderr.on('data', forward)
    child.on('error', reject)
    child.on('close', code => resolveRun({ code, log: tail }))
  })
}

// Benchmark mode never writes the usage file, so the record is read back from the dump the agent prints.
export function parseUsageRecord(log) {
  const marker = '=== Usage ===\n'
  const start = log.lastIndexOf(marker)
  if (start < 0) return null
  const body = log.slice(start + marker.length)
  const end = body.indexOf('\n}\n')
  try { return JSON.parse(end < 0 ? body : body.slice(0, end + 2)) } catch { return null }
}

export function readFindings(path) {
  let report
  try { report = JSON.parse(readFileSync(path, 'utf8')) } catch (err) { throw new Error(`could not read ${path}: ${err.message}`) }
  if (!Array.isArray(report?.findings)) throw new Error(`${path} has no findings array`)
  return report
}

export async function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      model: { type: 'string' },
      'judge-model': { type: 'string' },
      repo: { type: 'string' },
      base: { type: 'string' },
      effort: { type: 'string' },
      'judge-effort': { type: 'string' },
      breadth: { type: 'boolean', default: false },
      'second-look': { type: 'boolean', default: false },
      lenses: { type: 'string' },
      out: { type: 'string' },
      debug: { type: 'boolean', default: false },
      'no-canary': { type: 'boolean', default: false },
    },
  })
  assertModels(values)
  const repo = resolve(values.repo ?? process.cwd())
  const keepOut = !!values.out || values.debug
  const outDir = resolve(values.out ?? mkdtempSync(join(tmpdir(), 'local-review-')))
  const emptyCwd = mkdtempSync(join(tmpdir(), 'local-review-cwd-'))
  try {
    const inputs = prepareInputs({ repo, base: values.base, outDir })
    if (!inputs.diff.trim()) {
      console.error(`No changes between ${inputs.baseRef} and HEAD: nothing to review`)
      return 0
    }
    if (!existsSync(BUNDLE)) throw new UsageError(`${BUNDLE} is missing: run npm run bundle first`)
    console.error(`Reviewing ${inputs.baseRef}..${inputs.pr.head.slice(0, 12)} in ${repo} (output ${outDir})`)
    const { code, log } = await runAgent(buildAgentEnv({ values, repo, outDir, inputs }), emptyCwd)

    const record = parseUsageRecord(log)
    if (record) writeFileSync(join(outDir, 'usage.json'), JSON.stringify(record, null, 2) + '\n')
    if (code !== 0) throw new Error(`agent exited with code ${code}`)
    if (!record) throw new Error('the agent wrote no usage record: the run did not complete')
    if (record.error || record.action === 'ERROR') throw new Error(`review failed: ${record.error?.message ?? 'unknown error'}`)
    if (/Benchmark review failed/.test(log)) throw new Error('review failed: see the log above')
    if (record.skip_reason) {
      console.error(`Review skipped: ${record.skip_reason}`)
      return 0
    }
    process.stdout.write(renderFindings(readFindings(join(outDir, 'findings.json')), { baseRef: inputs.baseRef, head: inputs.pr.head, diffOnly: /^ {2}codex-cli network canary: unavailable \(/m.test(log) }) + '\n')
    return 0
  } finally {
    rmSync(emptyCwd, { recursive: true, force: true })
    if (!keepOut) rmSync(outDir, { recursive: true, force: true })
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().then(code => process.exit(code), err => {
    console.error(err instanceof UsageError ? err.message : `local-review failed: ${err.message}`)
    process.exit(1)
  })
}
