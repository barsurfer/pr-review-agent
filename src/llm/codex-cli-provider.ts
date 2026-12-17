import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { homedir, tmpdir } from 'os'
import { join } from 'path'
import { runNetworkCanary, type CanaryResult } from './codex-cli-canary.js'
import { DeadlineAbortError, missingRequired, requireText, sumAttempts } from './shared.js'
import type { LLMProvider, LLMUsage, LLMOptions, UserPart } from './shared.js'

export type SpawnFn = (command: string, args: string[], options: SpawnOptions) => ChildProcess

export interface CodexCliOptions {
  spawn?: SpawnFn
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  killTree?: (child: ChildProcess) => void
  canaryHome?: string
}

// Codex's shell tools can read their env, so only what Codex needs to start and find its login reaches it; VCS tokens and API keys never do.
const CHILD_ENV = new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'PSMODULEPATH', 'TEMP', 'TMP', 'TMPDIR',
  'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432',
  'USERNAME', 'USER', 'LANG', 'LC_ALL', 'SHELL', 'CODEX_HOME', 'RUST_LOG',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS',
])
// User config adds plugins and MCP servers and the built-in apps server adds the ChatGPT account's tools, all outside the sandbox; web search can open the reviewed PR's page, and a PR-authored AGENTS.md would become instructions.
const LOCKDOWN_ARGS = ['--ignore-user-config', '-c', 'web_search="disabled"', '-c', 'project_doc_max_bytes=0', '-c', 'features.apps=false']
const SANDBOX_MODE = 'read-only'
// Under -s read-only the elevated and unelevated Windows sandboxes still let node fetch reach the internet; only MXC blocks egress, and an explicit mxc fails instead of falling back.
const WINDOWS_SANDBOX_ARGS = ['-c', 'windows.sandbox="mxc"']
const CODEX_EFFORTS = ['low', 'medium', 'high', 'xhigh']
const DEFAULT_TIMEOUT_SECONDS = 1200
// Codex's websocket to the model can hang for ~18 min until the server resets it, with no idle detection of its own; normal gaps between --json events stay under 30s.
const DEFAULT_IDLE_SECONDS = 300
const STDERR_TAIL_CHARS = 2000
// createProvider() builds a new provider per model call, so the verdict is cached per process (failures included) to keep one run on one verdict.
const canaryMemo = new Map<string, Promise<CanaryResult>>()

export function resetNetworkCanaryCache(): void {
  canaryMemo.clear()
}

let debugSeq = 0

class CodexStallError extends Error {
  constructor(message: string, readonly usage: LLMUsage) {
    super(message)
    this.name = 'CodexStallError'
  }
}

const REPO_ACCESS_ADDON = `Repository access overrides the diff-only rules above. You run inside a read-only checkout of the repository at the reviewed commit and can read any file and run read-only commands. Still review only what this change introduced, and do not report problems in untouched code unless the change breaks it, but do read callers, definitions, tests and configuration to confirm or rule out a finding instead of assuming code outside the diff works. Do not raise a reviewability finding just because code lies outside the diff. When a finding depends on code outside the diff, name that file and line in the finding. When judging candidates, open the cited file to verify a location before calling a finding unverifiable.`

type Schema = Record<string, unknown>

const isRecord = (v: unknown): v is Schema => !!v && typeof v === 'object' && !Array.isArray(v)

function nullable(node: Schema): Schema {
  const type = node.type
  if (typeof type === 'string' && type !== 'object' && type !== 'array') {
    return { ...node, type: [type, 'null'], ...(Array.isArray(node.enum) ? { enum: [...node.enum, null] } : {}) }
  }
  return { anyOf: [node, { type: 'null' }] }
}

// Codex's structured output rejects optional keys, so each becomes required-but-nullable; the caller strips the nulls again.
export function toStrictSchema(schema: Schema): Schema {
  const walk = (node: Schema): Schema => {
    const out: Schema = { ...node }
    if (isRecord(node.properties)) {
      const required = new Set<string>(Array.isArray(node.required) ? node.required as string[] : [])
      const properties: Schema = {}
      for (const [key, child] of Object.entries(node.properties)) {
        const strict = isRecord(child) ? walk(child) : child
        properties[key] = !required.has(key) && isRecord(strict) ? nullable(strict) : strict
      }
      out.properties = properties
      out.required = Object.keys(properties)
      out.additionalProperties = false
    }
    if (isRecord(node.items)) out.items = walk(node.items)
    return out
  }
  return walk(structuredClone(schema))
}

export function stripOptionalNulls(value: unknown, schema: Schema): void {
  if (Array.isArray(value)) {
    if (isRecord(schema.items)) for (const el of value) stripOptionalNulls(el, schema.items)
    return
  }
  if (!isRecord(value) || !isRecord(schema.properties)) return
  const required = new Set<string>(Array.isArray(schema.required) ? schema.required as string[] : [])
  for (const [key, child] of Object.entries(schema.properties)) {
    if (value[key] === null && !required.has(key)) delete value[key]
    else if (value[key] !== undefined && isRecord(child)) stripOptionalNulls(value[key], child)
  }
}

export function codexEffort(effort: string | undefined): string | undefined {
  const value = (effort ?? '').trim().toLowerCase()
  if (!value) return undefined
  const mapped = value === 'max' ? 'xhigh' : value
  if (!CODEX_EFFORTS.includes(mapped)) throw new Error(`Unsupported effort "${effort}" for codex-cli (use ${[...CODEX_EFFORTS, 'max'].join('|')})`)
  return mapped
}

const flatten = (user: string | UserPart[]): string => (typeof user === 'string' ? user : user.map(p => p.text).join(''))

interface CodexRun {
  code: number | null
  usage: LLMUsage
  lastError: string
  stderrTail: string
}

interface UsageTotals { input: number; cached: number; output: number; reasoning: number }

function foldEvent(line: string, totals: UsageTotals, state: { lastError: string }): void {
  let event: { type?: string; message?: string; error?: { message?: string }; usage?: Record<string, number> }
  try { event = JSON.parse(line) } catch { return }
  if (event.type === 'turn.completed' && event.usage) {
    totals.input += event.usage.input_tokens ?? 0
    totals.cached += event.usage.cached_input_tokens ?? 0
    totals.output += event.usage.output_tokens ?? 0
    totals.reasoning += event.usage.reasoning_output_tokens ?? 0
  } else if (event.type === 'error' && typeof event.message === 'string') {
    state.lastError = event.message
  } else if (event.type === 'turn.failed' && typeof event.error?.message === 'string') {
    state.lastError = event.error.message
  }
}

export class CodexCliProvider implements LLMProvider {
  private readonly spawnFn: SpawnFn
  private readonly platform: NodeJS.Platform
  private readonly env: NodeJS.ProcessEnv
  private readonly killTreeFn: (child: ChildProcess) => void
  private readonly canaryHome: string | undefined

  constructor(options: CodexCliOptions = {}) {
    this.spawnFn = options.spawn ?? nodeSpawn
    this.platform = options.platform ?? process.platform
    this.env = options.env ?? process.env
    this.killTreeFn = options.killTree ?? (child => this.killTree(child))
    this.canaryHome = options.canaryHome
  }

  async complete(system: string, user: string, opts: LLMOptions): Promise<{ text: string; usage: LLMUsage }> {
    const { text, usage } = await this.exec(system, user, undefined, opts)
    return { text: requireText(text, usage), usage }
  }

  async completeStructured<T>(system: string, user: string | UserPart[], schema: Schema, opts: LLMOptions): Promise<{ object: T; usage: LLMUsage }> {
    const { text, usage } = await this.exec(system, user, toStrictSchema(schema), opts)
    let object: unknown
    try {
      object = JSON.parse(text)
    } catch (err: unknown) {
      throw Object.assign(new Error(`codex-cli returned malformed JSON from ${opts.model}: ${(err as Error).message}`), { usage })
    }
    stripOptionalNulls(object, schema)
    const missing = missingRequired(object, schema, true, opts.tolerateMissing)
    if (missing.length) throw Object.assign(new Error(`codex-cli structured output from ${opts.model} missing ${missing.join(', ')}`), { usage })
    return { object: object as T, usage }
  }

  private async exec(system: string, user: string | UserPart[], strictSchema: Schema | undefined, opts: LLMOptions): Promise<{ text: string; usage: LLMUsage }> {
    const effort = codexEffort(opts.effort)
    if (opts.signal?.aborted) throw new DeadlineAbortError(`Model call aborted before it started (${opts.model})`)
    let diffOnly = false
    if ((this.env.CLI_NETWORK_CANARY ?? '').trim().toLowerCase() === 'true') {
      diffOnly = await this.networkCanary()
      if (opts.signal?.aborted) throw new DeadlineAbortError(`Model call aborted before it started (${opts.model})`)
    }
    const repoDir = diffOnly ? '' : (this.env.CLI_REPO_DIR ?? '').trim()
    if (repoDir && !(existsSync(repoDir) && statSync(repoDir).isDirectory())) throw new Error(`CLI_REPO_DIR "${repoDir}" is not a directory`)
    const prompt = `# Instructions\n\n${system}${repoDir ? `\n\n${REPO_ACCESS_ADDON}` : ''}\n\n# Input\n\n${flatten(user)}\n`
    try {
      return await this.attempt(prompt, repoDir, strictSchema, effort, opts)
    } catch (err: unknown) {
      if (!(err instanceof CodexStallError)) throw err
      if (opts.signal?.aborted) throw new DeadlineAbortError(`Model call aborted at the pass deadline (${opts.model})`, err.usage)
      console.warn(`  ${err.message} — retrying once`)
      try {
        const retry = await this.attempt(prompt, repoDir, strictSchema, effort, opts)
        return { text: retry.text, usage: sumAttempts(err.usage, retry.usage) }
      } catch (retryErr: unknown) {
        const usage = (retryErr as { usage?: LLMUsage } | null)?.usage
        throw usage ? Object.assign(retryErr as Error, { usage: sumAttempts(err.usage, usage) }) : retryErr
      }
    }
  }

  private async attempt(prompt: string, repoDir: string, strictSchema: Schema | undefined, effort: string | undefined, opts: LLMOptions): Promise<{ text: string; usage: LLMUsage }> {
    const dir = mkdtempSync(join(tmpdir(), 'codex-cli-'))
    try {
      const emptyDir = join(dir, 'cwd')
      mkdirSync(emptyDir)
      const lastMessage = join(dir, 'last-message.txt')
      const args = ['exec', '-s', SANDBOX_MODE, ...(this.platform === 'win32' ? WINDOWS_SANDBOX_ARGS : []), ...LOCKDOWN_ARGS, '-C', repoDir || emptyDir, '-m', opts.model]
      if (strictSchema) {
        const schemaFile = join(dir, 'schema.json')
        writeFileSync(schemaFile, JSON.stringify(strictSchema))
        args.push('--output-schema', schemaFile)
      }
      if (effort) args.push('-c', `model_reasoning_effort=${effort}`)
      args.push('--ephemeral', '--json', '-o', lastMessage)
      if (!repoDir) args.push('--skip-git-repo-check')
      args.push('-')

      const debug = this.debugBase(opts.model)
      if (debug) {
        writeFileSync(`${debug}.prompt.md`, prompt)
        console.log(`  codex-cli debug: ${debug}.{prompt.md,events.log,stderr.log}`)
      }
      const run = await this.run(args, prompt, emptyDir, opts, debug)
      if (run.code !== 0) throw Object.assign(new Error(`codex exec exited with code ${run.code}: ${run.lastError || run.stderrTail || 'no error output'}`), { usage: run.usage })
      if (!existsSync(lastMessage)) throw Object.assign(new Error(`codex exec wrote no final message${run.lastError ? `: ${run.lastError}` : ''}`), { usage: run.usage })
      return { text: readFileSync(lastMessage, 'utf-8'), usage: run.usage }
    } finally {
      try { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) } catch { /* a still-dying child can hold the dir; the OS temp sweep gets it */ }
    }
  }

  private defaultCanaryHome(): string {
    const base = this.platform === 'win32' ? (this.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')) : join(this.env.HOME || homedir(), '.cache')
    return join(base, 'pr-review-agent', 'codex-canary-home')
  }

  private async networkCanary(): Promise<boolean> {
    const command = (this.env.CODEX_CLI_PATH ?? '').trim() || 'codex'
    const key = `${this.platform}\0${command}`
    let pending = canaryMemo.get(key)
    if (!pending) {
      pending = runNetworkCanary({
        command,
        platform: this.platform,
        env: this.childEnv(false),
        sandboxArgs: ['-c', `sandbox_mode="${SANDBOX_MODE}"`, ...(this.platform === 'win32' ? WINDOWS_SANDBOX_ARGS : [])],
        spawn: this.spawnFn,
        killTree: this.killTreeFn,
        home: this.canaryHome ?? this.defaultCanaryHome(),
      }).then(result => {
        const line = `codex-cli network canary: ${result.verdict} (${result.detail}) in ${result.ms} ms, ${result.version}`
        if (result.verdict === 'blocked') console.log(`  ${line}${this.platform === 'darwin' ? '; the exec code-mode path is not covered' : ''}`)
        else if (result.verdict === 'unavailable') console.warn(`  ${line}; running diff-only with no repo access`)
        return result
      })
      canaryMemo.set(key, pending)
    }
    const result = await pending
    if (result.verdict === 'leak') throw new Error(`codex-cli network canary: ${result.detail}`)
    if (result.verdict === 'inconclusive') throw new Error(`codex-cli network canary inconclusive, refusing to call the model: ${result.detail}`)
    return result.verdict === 'unavailable'
  }

  private debugBase(model: string): string | undefined {
    const dir = (this.env.CLI_DEBUG_DIR ?? '').trim()
    if (!dir) return undefined
    mkdirSync(dir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    return join(dir, `${stamp}-${++debugSeq}-${model.replace(/[^\w.-]/g, '_')}`)
  }

  private secondsSetting(name: string, fallback: number, allowZero = false): number {
    const raw = (this.env[name] ?? '').trim()
    const secs = Number(raw)
    return raw && Number.isFinite(secs) && (secs > 0 || (allowZero && secs === 0)) ? secs : fallback
  }

  private childEnv(debug: boolean): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(this.env).filter(([k]) => CHILD_ENV.has(k.toUpperCase())))
    // The --json stream goes silent during a stalled model turn; Codex's own tracing on stderr shows reconnects and retries.
    if (debug && !env.RUST_LOG) env.RUST_LOG = 'info'
    return env
  }

  private run(args: string[], prompt: string, cwd: string, opts: LLMOptions, debug?: string): Promise<CodexRun> {
    const command = (this.env.CODEX_CLI_PATH ?? '').trim() || 'codex'
    const timeoutSecs = this.secondsSetting('CLI_CALL_TIMEOUT_SECONDS', DEFAULT_TIMEOUT_SECONDS)
    const idleSecs = this.secondsSetting('CLI_IDLE_TIMEOUT_SECONDS', DEFAULT_IDLE_SECONDS, true)
    return new Promise((resolve, reject) => {
      const totals: UsageTotals = { input: 0, cached: 0, output: 0, reasoning: 0 }
      const state = { lastError: '' }
      let stderrTail = ''
      let pending = ''
      let settled = false
      let child: ChildProcess
      const started = Date.now()
      const elapsed = (): string => ((Date.now() - started) / 1000).toFixed(1)
      // Codex events carry no timestamps, so each line is prefixed with seconds since spawn to show where a slow call spent its time.
      const logEvent = (line: string): void => { if (debug) appendFileSync(`${debug}.events.log`, `${elapsed()}\t${line}\n`) }
      const logEnd = (outcome: string): void => {
        if (!debug) return
        logEvent(`# ${outcome}`)
        console.log(`  codex-cli ${opts.model}: ${outcome} after ${elapsed()}s`)
      }
      const usage = (): LLMUsage => ({
        input_tokens: Math.max(0, totals.input - totals.cached),
        output_tokens: totals.output,
        cache_read_input_tokens: totals.cached,
        cache_creation_input_tokens: 0,
        cost_usd: 0,
        ...(totals.reasoning > 0 ? { reasoning_tokens: totals.reasoning } : {}),
      })
      const finish = (fn: () => void): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        clearTimeout(idleTimer)
        opts.signal?.removeEventListener('abort', onAbort)
        fn()
      }
      const killAnd = (err: Error): void => {
        finish(() => reject(err))
        this.killTreeFn(child)
      }
      const onAbort = (): void => {
        logEnd('aborted at the pass deadline')
        killAnd(new DeadlineAbortError(`Model call aborted at the pass deadline (${opts.model})`, usage()))
      }
      const timer = setTimeout(() => {
        logEnd('timed out')
        killAnd(Object.assign(new Error(`codex exec timed out after ${timeoutSecs}s (CLI_CALL_TIMEOUT_SECONDS)`), { usage: usage() }))
      }, timeoutSecs * 1000)
      let idleTimer: NodeJS.Timeout | undefined
      const armIdle = (): void => {
        if (!idleSecs || settled) return
        clearTimeout(idleTimer)
        idleTimer = setTimeout(() => {
          logEnd(`no events for ${idleSecs}s`)
          killAnd(new CodexStallError(`codex exec sent no events for ${idleSecs}s (CLI_IDLE_TIMEOUT_SECONDS)`, usage()))
        }, idleSecs * 1000)
      }
      armIdle()

      try {
        child = this.spawnFn(command, args, { cwd, env: this.childEnv(!!debug), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, ...(this.platform === 'win32' ? {} : { detached: true }) })
      } catch (err: unknown) {
        clearTimeout(timer)
        clearTimeout(idleTimer)
        reject(err)
        return
      }
      opts.signal?.addEventListener('abort', onAbort, { once: true })

      child.on('error', (err: NodeJS.ErrnoException) => finish(() => reject(err.code === 'ENOENT'
        ? new Error(`Codex CLI not found at "${command}"; install it or set CODEX_CLI_PATH`)
        : err)))
      // A multi-byte character can straddle two chunks; the stream decoder joins it instead of each chunk decoding to U+FFFD.
      child.stdout?.setEncoding('utf8')
      child.stderr?.setEncoding('utf8')
      child.stdout?.on('data', (chunk: Buffer | string) => {
        armIdle()
        const lines = (pending + chunk.toString()).split('\n')
        pending = lines.pop() ?? ''
        for (const line of lines) {
          if (!line.trim()) continue
          logEvent(line)
          foldEvent(line, totals, state)
        }
      })
      child.stderr?.on('data', (chunk: Buffer | string) => {
        if (debug) appendFileSync(`${debug}.stderr.log`, chunk)
        stderrTail = (stderrTail + chunk.toString()).slice(-STDERR_TAIL_CHARS)
      })
      child.on('close', (code: number | null) => {
        if (pending.trim()) {
          logEvent(pending)
          foldEvent(pending, totals, state)
        }
        if (!settled) logEnd(`exit ${code}`)
        finish(() => resolve({ code, usage: usage(), lastError: state.lastError, stderrTail: stderrTail.trim() }))
      })
      child.stdin?.on('error', () => {})
      child.stdin?.end(prompt)
    })
  }

  private killTree(child: ChildProcess): void {
    const pid = child.pid
    if (pid === undefined) return
    if (this.platform === 'win32') {
      this.spawnFn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => {})
      return
    }
    try { process.kill(-pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
  }
}
