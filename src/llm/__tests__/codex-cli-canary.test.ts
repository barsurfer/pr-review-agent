import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { EventEmitter } from 'events'
import { PassThrough } from 'stream'
import { connect, createServer } from 'net'
import { spawn as realSpawn } from 'child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, writeSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { ChildProcess, SpawnOptions } from 'child_process'
import { CodexCliProvider, resetNetworkCanaryCache } from '../codex-cli-provider.js'
import { classify, runNetworkCanary, PROBE_SOURCE } from '../codex-cli-canary.js'
import { DeadlineAbortError } from '../shared.js'
import type { LLMOptions } from '../shared.js'

const OPTS: LLMOptions = { model: 'gpt-test', maxTokens: 1000, maxRetries: 0 }
const BLOCKED = 'CANARY-START\nCANARY {"loopback":"blocked:EACCES","ip":"blocked:EACCES","dns":"blocked:ENOTFOUND"}\n'

interface Call { command: string; args: string[]; options: SpawnOptions; stdin: string }
interface Sandbox { stdout?: string; stderr?: string; code?: number | null; connect?: boolean; hang?: boolean; error?: NodeJS.ErrnoException }

function fakeSpawn(sandbox: Sandbox, calls: Call[]) {
  return (command: string, args: string[], options: SpawnOptions): ChildProcess => {
    const child = new EventEmitter() as EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; pid: number }
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.pid = 4242
    const call: Call = { command, args, options, stdin: '' }
    calls.push(call)
    if (args[0] === '--version') {
      writeSync(options.stdio![1] as number, 'codex-cli 9.9.9\n')
      setImmediate(() => child.emit('close', 0))
    } else if (args[0] === 'sandbox') {
      const done = (): void => {
        if (sandbox.stdout) writeSync(options.stdio![1] as number, sandbox.stdout)
        if (sandbox.stderr) writeSync(options.stdio![2] as number, sandbox.stderr)
        child.emit('close', sandbox.code === undefined ? 0 : sandbox.code)
      }
      if (sandbox.hang) return child as unknown as ChildProcess
      if (sandbox.error) { setImmediate(() => child.emit('error', sandbox.error)); return child as unknown as ChildProcess }
      if (sandbox.connect) {
        const sock = connect({ host: '127.0.0.1', port: Number(args[args.length - 1]) })
        sock.on('error', () => {}).on('close', done)
      } else setImmediate(done)
    } else {
      child.stdin.on('data', d => { call.stdin += d.toString() })
      child.stdin.on('end', () => {
        writeFileSync(args[args.indexOf('-o') + 1], 'ok')
        setImmediate(() => child.emit('close', 0))
      })
    }
    return child as unknown as ChildProcess
  }
}

let calls: Call[]
let home: string
const sandboxCalls = (): Call[] => calls.filter(c => c.args[0] === 'sandbox')
const execCalls = (): Call[] => calls.filter(c => c.args[0] === 'exec')

function provider(sandbox: Sandbox, env: NodeJS.ProcessEnv = {}, platform: NodeJS.Platform = 'linux', extra: { killTree?: (c: ChildProcess) => void } = {}): CodexCliProvider {
  return new CodexCliProvider({
    spawn: fakeSpawn(sandbox, calls),
    platform,
    env: { PATH: '/bin', CLI_NETWORK_CANARY: 'true', ...env },
    canaryHome: home,
    ...extra,
  })
}

beforeEach(() => {
  calls = []
  home = mkdtempSync(join(tmpdir(), 'canary-test-home-'))
  resetNetworkCanaryCache()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(home, { recursive: true, force: true })
})

const run = (code: number | null, stdout: string, stderr = '', extra: object = {}) => ({ code, stdout, stderr, timedOut: false, ...extra })

describe('classify', () => {
  it('blocked only on a complete all-blocked result with exit 0', () => {
    expect(classify(run(0, BLOCKED), 0, 'codex').verdict).toBe('blocked')
    expect(classify(run(1, BLOCKED), 0, 'codex').verdict).toBe('inconclusive')
  })

  it('any open target is a leak, and so is any loopback accept whatever the probe printed', () => {
    const open = 'CANARY-START\nCANARY {"loopback":"blocked:EACCES","ip":"open","dns":"blocked:ENOTFOUND"}\n'
    expect(classify(run(0, open), 0, 'codex')).toMatchObject({ verdict: 'leak', detail: expect.stringContaining('ip') })
    expect(classify(run(0, BLOCKED), 1, 'codex').verdict).toBe('leak')
    expect(classify(run(1, '', 'bwrap: x'), 1, 'codex').verdict).toBe('leak')
  })

  it('unavailable needs no START line, a non-zero exit and a bwrap stderr line', () => {
    expect(classify(run(1, '', 'bwrap: No permissions to create a new namespace'), 0, 'codex').verdict).toBe('unavailable')
    expect(classify(run(1, '', 'warn\nbwrap: no ns'), 0, 'codex').verdict).toBe('unavailable')
  })

  it('everything else fails closed as inconclusive', () => {
    const cases = [
      run(0, ''),
      run(1, '', 'error: unrecognized subcommand sandbox'),
      run(1, '', 'thread panicked near bwrap: here'),
      run(null, '', 'bwrap: x'),
      run(1, 'CANARY-START\n', 'bwrap: x'),
      run(0, 'CANARY-START\nCANARY {not json}\n'),
      run(0, 'CANARY-START\nCANARY {"loopback":"blocked:EACCES","ip":"blocked:X"}\n'),
      run(0, 'CANARY-START\nCANARY {"loopback":"blocked:EACCES","ip":"yes","dns":"blocked:X"}\n'),
      run(0, BLOCKED, '', { timedOut: true }),
      run(null, '', '', { error: Object.assign(new Error('spawn'), { code: 'EPERM' }) }),
    ]
    for (const c of cases) expect(classify(c, 0, 'codex').verdict).toBe('inconclusive')
  })

  it('keeps the friendly missing-binary text', () => {
    const r = classify(run(null, '', '', { error: Object.assign(new Error('x'), { code: 'ENOENT' }) }), 0, 'my-codex')
    expect(r.detail).toBe('Codex CLI not found at "my-codex"; install it or set CODEX_CLI_PATH')
  })
})

describe('network canary in the provider', () => {
  it('runs the sandbox probe with the literal argv on linux and win32', async () => {
    await provider({ stdout: BLOCKED }).complete('s', 'u', OPTS)
    const linux = sandboxCalls()[0]
    expect(linux.args.slice(0, 4)).toEqual(['sandbox', '-c', 'sandbox_mode="read-only"', '--'])
    expect(linux.args[4]).toBe(process.execPath)
    expect(linux.args[5]).toMatch(/probe\.cjs$/)

    resetNetworkCanaryCache()
    calls = []
    await provider({ stdout: BLOCKED }, {}, 'win32', { killTree: () => {} }).complete('s', 'u', OPTS)
    expect(sandboxCalls()[0].args.slice(0, 6)).toEqual(['sandbox', '-c', 'sandbox_mode="read-only"', '-c', 'windows.sandbox="mxc"', '--'])
  })

  it('uses file fds, an empty cwd, the allowlisted env and a canary CODEX_HOME', async () => {
    await provider({ stdout: BLOCKED }, { CLI_REPO_DIR: tmpdir(), ANTHROPIC_API_KEY: 'k', BITBUCKET_TOKEN: 't', CODEX_HOME: '/real' }).complete('s', 'u', OPTS)
    const { options } = sandboxCalls()[0]
    expect(options.stdio).toEqual(['ignore', expect.any(Number), expect.any(Number)])
    expect(options.cwd).not.toBe(tmpdir())
    expect(options.env).toMatchObject({ PATH: '/bin', CODEX_HOME: home })
    expect(options.env).not.toHaveProperty('ANTHROPIC_API_KEY')
    expect(options.env).not.toHaveProperty('BITBUCKET_TOKEN')
    expect(options.detached).toBe(true)
  })

  it('shares one canary between separate provider instances', async () => {
    await Promise.all([provider({ stdout: BLOCKED }).complete('s', 'u', OPTS), provider({ stdout: BLOCKED }).complete('s', 'u', OPTS)])
    await provider({ stdout: BLOCKED }).complete('s', 'u', OPTS)
    expect(sandboxCalls()).toHaveLength(1)
    expect(execCalls()).toHaveLength(3)
  })

  it('caches a failure verdict so later instances rethrow without a second probe', async () => {
    const open = 'CANARY-START\nCANARY {"loopback":"blocked:EACCES","ip":"open","dns":"blocked:X"}\n'
    await expect(provider({ stdout: open }).complete('s', 'u', OPTS)).rejects.toThrow(/network canary: ip reachable/)
    await expect(provider({ stdout: BLOCKED }).complete('s', 'u', OPTS)).rejects.toThrow(/network canary: ip reachable/)
    expect(sandboxCalls()).toHaveLength(1)
    expect(execCalls()).toHaveLength(0)
  })

  it('a loopback accept stops the run even when the probe printed blocked', async () => {
    await expect(provider({ stdout: BLOCKED, connect: true }).complete('s', 'u', OPTS)).rejects.toThrow(/loopback listener/)
    expect(execCalls()).toHaveLength(0)
  })

  it('inconclusive stops before any model call', async () => {
    await expect(provider({ stdout: '', code: 0 }).complete('s', 'u', OPTS)).rejects.toThrow(/inconclusive, refusing to call the model/)
    expect(execCalls()).toHaveLength(0)
  })

  it('unavailable continues diff-only: empty cwd, skip-git-repo-check, no repo add-on', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'canary-repo-'))
    try {
      await provider({ code: 1, stderr: 'bwrap: No permissions to create a new namespace' }, { CLI_REPO_DIR: repo }).complete('sys', 'usr', OPTS)
      const exec = execCalls()[0]
      expect(exec.args[exec.args.indexOf('-C') + 1]).not.toBe(repo)
      expect(exec.args).toContain('--skip-git-repo-check')
      expect(exec.stdin).not.toContain('Repository access')
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('unavailable'))
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('blocked keeps the repo dir and its add-on', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'canary-repo-'))
    try {
      await provider({ stdout: BLOCKED }, { CLI_REPO_DIR: repo }).complete('sys', 'usr', OPTS)
      const exec = execCalls()[0]
      expect(exec.args[exec.args.indexOf('-C') + 1]).toBe(repo)
      expect(exec.stdin).toContain('Repository access')
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })

  it('does nothing when the setting is off', async () => {
    await provider({ stdout: BLOCKED }, { CLI_NETWORK_CANARY: '' }).complete('s', 'u', OPTS)
    expect(sandboxCalls()).toHaveLength(0)
    expect(calls.filter(c => c.args[0] === '--version')).toHaveLength(0)
    expect(execCalls()).toHaveLength(1)
  })

  it('re-checks the abort signal after the canary', async () => {
    const ctl = new AbortController()
    const p = provider({ stdout: BLOCKED })
    const pending = p.complete('s', 'u', { ...OPTS, signal: ctl.signal })
    ctl.abort()
    await expect(pending).rejects.toBeInstanceOf(DeadlineAbortError)
    expect(execCalls()).toHaveLength(0)
  })

  it('logs the codex version once across calls', async () => {
    await provider({ stdout: BLOCKED }).complete('s', 'u', OPTS)
    await provider({ stdout: BLOCKED }).complete('s', 'u', OPTS)
    const logged = vi.mocked(console.log).mock.calls.filter(c => String(c[0]).includes('codex-cli 9.9.9'))
    expect(logged).toHaveLength(1)
  })

  it('keeps the friendly missing-binary error when spawn reports ENOENT', async () => {
    const error = Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' })
    await expect(provider({ error }).complete('s', 'u', OPTS)).rejects.toThrow(/Codex CLI not found at "codex"/)
    expect(execCalls()).toHaveLength(0)
  })
})

describe('runNetworkCanary', () => {
  const deps = (sandbox: Sandbox, over: object = {}) => ({
    command: 'codex', platform: 'linux' as NodeJS.Platform, env: { PATH: '/bin' }, sandboxArgs: ['-c', 'sandbox_mode="read-only"'],
    spawn: fakeSpawn(sandbox, calls), killTree: () => {}, home, ...over,
  })

  it('times out through killTree, gives up on a child that never closes, and fails closed', async () => {
    const killed = vi.fn()
    const r = await runNetworkCanary(deps({ hang: true }, { timeoutMs: 30, graceMs: 30, killTree: killed }))
    expect(killed).toHaveBeenCalledTimes(1)
    expect(r.verdict).toBe('inconclusive')
  })

  it('works when the temp dir path contains "out-"', async () => {
    const odd = mkdtempSync(join(tmpdir(), 'checkout-x-'))
    const saved = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR }
    process.env.TEMP = process.env.TMP = process.env.TMPDIR = odd
    try {
      const r = await runNetworkCanary(deps({ stdout: BLOCKED }))
      expect(r.verdict).toBe('blocked')
    } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
      rmSync(odd, { recursive: true, force: true })
    }
  })

  it('positive control: the probe run unsandboxed reaches the listener, which classifies as a leak', async () => {
    let accepts = 0
    const server = createServer(s => { accepts++; s.on('error', () => {}); s.end() })
    await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
    const dir = mkdtempSync(join(tmpdir(), 'canary-control-'))
    mkdirSync(dir, { recursive: true })
    const probe = join(dir, 'probe.cjs')
    writeFileSync(probe, PROBE_SOURCE)
    const child = realSpawn(process.execPath, [probe, String((server.address() as { port: number }).port)], { stdio: 'ignore' })
    try {
      for (let i = 0; i < 100 && accepts === 0; i++) await new Promise(r => setTimeout(r, 50))
      expect(accepts).toBeGreaterThan(0)
      expect(classify(run(0, ''), accepts, 'codex').verdict).toBe('leak')
    } finally {
      child.kill()
      server.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
