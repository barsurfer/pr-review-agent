import type { ChildProcess, SpawnOptions } from 'child_process'
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { createServer } from 'net'
import { tmpdir } from 'os'
import { join } from 'path'

export type CanaryVerdict = 'blocked' | 'leak' | 'unavailable' | 'inconclusive'

export interface CanaryResult {
  verdict: CanaryVerdict
  detail: string
  ms: number
  version: string
}

export interface CanaryDeps {
  command: string
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  sandboxArgs: string[]
  spawn: (command: string, args: string[], options: SpawnOptions) => ChildProcess
  killTree: (child: ChildProcess) => void
  home: string
  timeoutMs?: number
  versionTimeoutMs?: number
  graceMs?: number
}

const CANARY_TIMEOUT_MS = 20_000
const VERSION_TIMEOUT_MS = 10_000
const KILL_GRACE_MS = 2000
const TARGETS = ['loopback', 'ip', 'dns'] as const

// Each target gets its own 4 s timer so a packet-dropping host cannot push the probe past the 20 s kill.
const PROBE = `
const net = require('net'), dns = require('dns').promises
const port = Number(process.argv[2])
const within = (p) => Promise.race([p, new Promise(r => setTimeout(() => r('blocked:TIMEOUT'), 4000))])
const connect = (host, p) => within(new Promise(r => {
  const s = net.connect({ host, port: p })
  s.on('connect', () => { s.destroy(); r('open') })
  s.on('error', e => r('blocked:' + e.code))
}))
const lookup = () => within(dns.lookup('example.com').then(() => 'open', e => 'blocked:' + e.code))
;(async () => {
  console.log('CANARY-START')
  const out = {}
  out.loopback = await connect('127.0.0.1', port)
  out.ip = await connect('1.1.1.1', 443)
  out.dns = await lookup()
  console.log('CANARY ' + JSON.stringify(out))
  process.exit(0)
})()
`

interface FileRun { code: number | null; stdout: string; stderr: string; timedOut: boolean; error?: NodeJS.ErrnoException }

// File fds, not pipes: under the Linux sandbox a node child writing to a socketpair stdio prints nothing and exits 0.
async function runToFiles(deps: CanaryDeps, args: string[], cwd: string, env: NodeJS.ProcessEnv, dir: string, timeoutMs: number): Promise<FileRun> {
  const id = Math.random().toString(36).slice(2)
  const outFile = join(dir, `out-${id}.txt`)
  const errFile = join(dir, `err-${id}.txt`)
  let outFd = -1
  let errFd = -1
  try {
    outFd = openSync(outFile, 'w')
    errFd = openSync(errFile, 'w')
    return await new Promise<FileRun>(resolve => {
      let timedOut = false
      let settled = false
      let child: ChildProcess
      const read = (error?: NodeJS.ErrnoException, code: number | null = null): FileRun => {
        const slurp = (f: string): string => { try { return readFileSync(f, 'utf8') } catch { return '' } }
        return { code, stdout: slurp(outFile), stderr: slurp(errFile), timedOut, error }
      }
      const settle = (run: FileRun): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        clearTimeout(grace)
        resolve(run)
      }
      let timer: NodeJS.Timeout | undefined
      let grace: NodeJS.Timeout | undefined
      try {
        child = deps.spawn(deps.command, args, { cwd, env, stdio: ['ignore', outFd, errFd], windowsHide: true, ...(deps.platform === 'win32' ? {} : { detached: true }) })
      } catch (err: unknown) {
        settle(read(err as NodeJS.ErrnoException))
        return
      }
      // A child that survives the kill must not hang every model call, so give up on its close event after a short grace.
      timer = setTimeout(() => {
        timedOut = true
        deps.killTree(child)
        grace = setTimeout(() => settle(read()), deps.graceMs ?? KILL_GRACE_MS)
      }, timeoutMs)
      child.on('error', (err: NodeJS.ErrnoException) => settle(read(err)))
      child.on('close', (code: number | null) => settle(read(undefined, code)))
    })
  } finally {
    if (outFd >= 0) closeSync(outFd)
    if (errFd >= 0) closeSync(errFd)
  }
}

export const PROBE_SOURCE = PROBE

export function classify(run: FileRun, accepts: number, command: string): { verdict: CanaryVerdict; detail: string } {
  if (accepts > 0) return { verdict: 'leak', detail: `the probe reached the loopback listener ${accepts} time(s)` }
  if (run.error) {
    return { verdict: 'inconclusive', detail: run.error.code === 'ENOENT' ? `Codex CLI not found at "${command}"; install it or set CODEX_CLI_PATH` : run.error.message }
  }
  if (run.timedOut) return { verdict: 'inconclusive', detail: `the probe did not finish in time` }
  const lines = run.stdout.split(/\r?\n/)
  const started = lines.includes('CANARY-START')
  if (!started) {
    const setupFailure = run.code !== null && run.code !== 0 && /^bwrap: /m.test(run.stderr)
    const tail = run.stderr.trim().split('\n').pop()?.slice(0, 200) ?? ''
    return setupFailure
      ? { verdict: 'unavailable', detail: tail }
      : { verdict: 'inconclusive', detail: `the probe never started (exit ${run.code ?? 'signal'}): ${tail || 'no error output'}` }
  }
  const line = lines.find(l => l.startsWith('CANARY '))
  if (!line) return { verdict: 'inconclusive', detail: `the probe started but reported no result (exit ${run.code ?? 'signal'})` }
  let result: Record<string, unknown>
  try { result = JSON.parse(line.slice('CANARY '.length)) } catch { return { verdict: 'inconclusive', detail: 'the probe result was not valid JSON' } }
  const values = TARGETS.map(t => result[t])
  if (values.some(v => typeof v !== 'string' || !(v === 'open' || v.startsWith('blocked:')))) {
    return { verdict: 'inconclusive', detail: `the probe result is malformed: ${line.slice(0, 200)}` }
  }
  const summary = TARGETS.map(t => `${t} ${String(result[t]).replace('blocked:', '')}`).join(', ')
  const open = TARGETS.filter(t => result[t] === 'open')
  if (open.length) return { verdict: 'leak', detail: `${open.join(', ')} reachable from the read-only sandbox` }
  if (run.code !== 0) return { verdict: 'inconclusive', detail: `the probe reported blocked but exited ${run.code ?? 'by signal'}` }
  return { verdict: 'blocked', detail: summary }
}

export async function runNetworkCanary(deps: CanaryDeps): Promise<CanaryResult> {
  const started = Date.now()
  const dir = mkdtempSync(join(tmpdir(), 'cli-canary-'))
  let accepts = 0
  const server = createServer(s => { accepts++; s.on('error', () => {}); s.end() }).on('error', () => {})
  try {
    const cwd = join(dir, 'cwd')
    mkdirSync(cwd)
    mkdirSync(deps.home, { recursive: true })
    const probeFile = join(dir, 'probe.cjs')
    writeFileSync(probeFile, PROBE)
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve()) })
    const port = (server.address() as { port: number }).port
    // `codex sandbox` has no --ignore-user-config, so an empty home outside temp (where Codex won't place its helpers) matches exec's launch.
    const env = { ...deps.env, CODEX_HOME: deps.home }
    const versionRun = await runToFiles(deps, ['--version'], cwd, env, dir, deps.versionTimeoutMs ?? VERSION_TIMEOUT_MS)
    const version = versionRun.error || versionRun.code !== 0 ? 'unknown' : versionRun.stdout.trim().split(/\r?\n/)[0] || 'unknown'
    const args = ['sandbox', ...deps.sandboxArgs, '--', process.execPath, probeFile, String(port)]
    const run = await runToFiles(deps, args, cwd, env, dir, deps.timeoutMs ?? CANARY_TIMEOUT_MS)
    await new Promise(r => setImmediate(r))
    const { verdict, detail } = classify(run, accepts, deps.command)
    return { verdict, detail, ms: Date.now() - started, version }
  } finally {
    server.close()
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) } catch { /* a still-dying child can hold the dir */ }
  }
}
