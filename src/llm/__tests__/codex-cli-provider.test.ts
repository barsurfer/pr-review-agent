import { describe, it, expect, beforeAll, afterEach } from 'vitest'
import { EventEmitter } from 'events'
import { PassThrough } from 'stream'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import type { ChildProcess, SpawnOptions } from 'child_process'
import { CodexCliProvider, toStrictSchema, stripOptionalNulls, type SpawnFn } from '../codex-cli-provider.js'
import { DeadlineAbortError } from '../shared.js'
import type { LLMOptions } from '../shared.js'

type Schema = Record<string, unknown>
const OPTS: LLMOptions = { model: 'gpt-test', maxTokens: 1000, maxRetries: 0 }

interface Call { command: string; args: string[]; options: SpawnOptions; stdin: string; schemaFile?: unknown; outFile: string; cwdExisted: boolean }

interface FakeSpec {
  events?: object[]
  lastMessage?: string
  code?: number
  stderr?: string
  hang?: boolean
  error?: NodeJS.ErrnoException
}

function fakeSpawn(spec: FakeSpec, calls: Call[] = []): SpawnFn {
  return (command, args, options) => {
    const child = new EventEmitter() as EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; pid: number; kill: () => boolean }
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.pid = 4242
    child.kill = () => true
    if (command === 'taskkill') { calls.push({ command, args, options, stdin: '', outFile: '', cwdExisted: false }); return child as unknown as ChildProcess }
    let stdin = ''
    child.stdin.on('data', d => { stdin += d.toString() })
    const outFile = args[args.indexOf('-o') + 1]
    const call: Call = { command, args, options, stdin: '', outFile, cwdExisted: false }
    calls.push(call)
    child.stdin.on('end', () => {
      call.stdin = stdin
      call.cwdExisted = existsSync(options.cwd as string)
      const schemaIdx = args.indexOf('--output-schema')
      if (schemaIdx >= 0) call.schemaFile = JSON.parse(readFileSync(args[schemaIdx + 1], 'utf-8'))
      if (spec.error) { setImmediate(() => child.emit('error', spec.error)); return }
      if (spec.hang) return
      if (spec.lastMessage !== undefined) writeFileSync(outFile, spec.lastMessage)
      for (const e of spec.events ?? []) child.stdout.write(JSON.stringify(e) + '\n')
      if (spec.stderr) child.stderr.write(spec.stderr)
      setImmediate(() => child.emit('close', spec.code ?? 0))
    })
    return child as unknown as ChildProcess
  }
}

const SCHEMA: Schema = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    note: { type: 'string' },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: { severity: { type: 'string', enum: ['LOW', 'HIGH'] }, file: { type: 'string' }, kind: { type: 'string', enum: ['a', 'b'] }, extra: { type: 'object', properties: { n: { type: 'integer' } }, required: ['n'], additionalProperties: false } },
        required: ['severity'],
        additionalProperties: false,
      },
    },
  },
  required: ['summary', 'findings'],
  additionalProperties: false,
}

function assertStrict(node: unknown, path = '$'): void {
  if (!node || typeof node !== 'object') return
  const n = node as Schema
  if (n.properties) {
    const keys = Object.keys(n.properties as object)
    expect([...(n.required as string[])].sort(), `${path}.required`).toEqual([...keys].sort())
    expect(n.additionalProperties, `${path}.additionalProperties`).toBe(false)
    for (const [k, v] of Object.entries(n.properties as object)) assertStrict(v, `${path}.${k}`)
  }
  if (n.items) assertStrict(n.items, `${path}[]`)
  for (const branch of (n.anyOf as unknown[] | undefined) ?? []) assertStrict(branch, `${path}|`)
}

describe('toStrictSchema', () => {
  it('makes every object strict, optional keys nullable, and leaves the original untouched', () => {
    const before = JSON.stringify(SCHEMA)
    const strict = toStrictSchema(SCHEMA) as { properties: Schema }
    expect(JSON.stringify(SCHEMA)).toBe(before)
    assertStrict(strict)
    expect(strict.properties.note).toEqual({ type: ['string', 'null'] })
    const item = ((strict.properties.findings as Schema).items as { properties: Schema }).properties
    expect(item.kind).toEqual({ type: ['string', 'null'], enum: ['a', 'b', null] })
    expect(item.severity).toEqual({ type: 'string', enum: ['LOW', 'HIGH'] })
    expect((item.extra as Schema).anyOf).toHaveLength(2)
  })

  describe('real schemas', () => {
    let client: typeof import('../../review/client.js')
    beforeAll(async () => {
      process.env.ANTHROPIC_API_KEY ||= 'test-key'
      client = await import('../../review/client.js')
    })

    it('transforms every reviewer, judge, breadth and shared variant without mutating it', () => {
      const schemas: Schema[] = [
        client.reviewOutputSchema(false), client.reviewOutputSchema(true, ['F1']),
        client.judgeOutputSchema(false, false), client.judgeOutputSchema(true, true, true, true),
        client.BREADTH_OUTPUT_SCHEMA as Schema, client.findingsOutputSchema({ alsoAffects: true, scenario: true, firstPassSites: true }),
        client.sharedOutputSchema({ lensRecommendation: true, alsoAffects: true, scenario: true, firstPassSites: true }),
      ]
      for (const s of schemas) {
        const before = JSON.stringify(s)
        assertStrict(toStrictSchema(s))
        expect(JSON.stringify(s)).toBe(before)
      }
    })
  })
})

describe('stripOptionalNulls', () => {
  it('deletes nulls at optional keys only, recursing into arrays', () => {
    const obj = { summary: 'x', note: null, findings: [{ severity: 'LOW', file: null, kind: 'a', extra: null }] }
    stripOptionalNulls(obj, SCHEMA)
    expect(obj).toEqual({ summary: 'x', findings: [{ severity: 'LOW', kind: 'a' }] })
  })

  it('round-trips a null-filled strict object to the original shape', () => {
    const original = { summary: 's', findings: [{ severity: 'HIGH', file: 'a.ts' }] }
    const filled = { summary: 's', note: null, findings: [{ severity: 'HIGH', file: 'a.ts', kind: null, extra: null }] }
    stripOptionalNulls(filled, SCHEMA)
    expect(filled).toEqual(original)
  })
})

describe('CodexCliProvider', () => {
  afterEach(() => { delete process.env.CLI_REPO_DIR })

  const env = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({ PATH: '/bin', ...extra })

  it('runs one codex exec with the expected argv, prompt, env and cleans up', async () => {
    const calls: Call[] = []
    const provider = new CodexCliProvider({
      spawn: fakeSpawn({
        lastMessage: JSON.stringify({ summary: 'ok', note: null, findings: [{ severity: 'LOW', file: null }] }),
        events: [{ type: 'turn.completed', usage: { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 50, reasoning_output_tokens: 20 } }, { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }],
      }, calls),
      platform: 'linux',
      env: env({
        OPENAI_API_KEY: 'a', codex_api_key: 'b', ANTHROPIC_API_KEY: 'c', ANTHROPIC_AUTH_TOKEN: 'd', OPENROUTER_API_KEY: 'e',
        BITBUCKET_TOKEN: 'f', AZURE_PAT: 'g', GITHUB_TOKEN: 'h', KEEP: 'no', CODEX_CLI_PATH: '/opt/codex',
        CODEX_HOME: '/h', UserProfile: 'C:/u', https_proxy: 'http://p',
      }),
    })
    const { object, usage } = await provider.completeStructured<{ summary: string; findings: unknown[] }>('SYS', [{ text: 'part1 ', cache: true }, { text: 'part2' }], SCHEMA, { ...OPTS, effort: 'high' })
    expect(object).toEqual({ summary: 'ok', findings: [{ severity: 'LOW' }] })
    expect(usage).toEqual({ input_tokens: 610, output_tokens: 55, cache_read_input_tokens: 400, cache_creation_input_tokens: 0, cost_usd: 0, reasoning_tokens: 20 })

    const [call] = calls
    expect(call.command).toBe('/opt/codex')
    const emptyDir = call.args[call.args.indexOf('-C') + 1]
    expect(call.args).toEqual([
      'exec', '-s', 'read-only', '--ignore-user-config', '-c', 'web_search="disabled"', '-c', 'project_doc_max_bytes=0', '-c', 'features.apps=false',
      '-C', emptyDir, '-m', 'gpt-test', '--output-schema', expect.any(String), '-c', 'model_reasoning_effort=high', '--ephemeral', '--json', '-o', call.outFile, '--skip-git-repo-check', '-',
    ])
    expect(call.options.cwd).toBe(emptyDir)
    expect(call.cwdExisted).toBe(true)
    expect(call.stdin).toBe('# Instructions\n\nSYS\n\n# Input\n\npart1 part2\n')
    expect(call.options.env).toEqual({ PATH: '/bin', CODEX_HOME: '/h', UserProfile: 'C:/u', https_proxy: 'http://p' })
    assertStrict(call.schemaFile)
    expect(existsSync(dirname(call.outFile))).toBe(false)
  })

  it('joins a multi-byte character split across stdout chunks', async () => {
    const message = { type: 'turn.failed', error: { message: 'café ✓' } }
    const bytes = Buffer.from(JSON.stringify(message) + '\n', 'utf8')
    const cut = bytes.indexOf(Buffer.from('✓', 'utf8')) + 1
    const spawn: SpawnFn = (command, args, options) => {
      const child = new EventEmitter() as EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; pid: number }
      child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.pid = 1
      child.stdin.on('finish', () => {
        child.stdout.write(bytes.subarray(0, cut))
        setImmediate(() => { child.stdout.write(bytes.subarray(cut)); setImmediate(() => child.emit('close', 1)) })
      })
      child.stdin.resume()
      return child as unknown as ChildProcess
    }
    await expect(new CodexCliProvider({ spawn, env: env() }).complete('S', 'u', OPTS)).rejects.toThrow(/exited with code 1: café ✓$/)
  })

  it('selects the MXC sandbox on Windows only', async () => {
    const run = async (platform: NodeJS.Platform) => {
      const calls: Call[] = []
      await new CodexCliProvider({ spawn: fakeSpawn({ lastMessage: 'ok' }, calls), platform, env: env() }).complete('S', 'u', OPTS)
      return calls[0].args
    }
    const win = await run('win32')
    expect(win.slice(0, 5)).toEqual(['exec', '-s', 'read-only', '-c', 'windows.sandbox="mxc"'])
    expect(win).toContain('--ignore-user-config')
    expect(await run('darwin')).not.toContain('windows.sandbox="mxc"')
  })

  it('runs in the repo with the access add-on when CLI_REPO_DIR is set', async () => {
    const calls: Call[] = []
    const repo = process.cwd()
    const provider = new CodexCliProvider({ spawn: fakeSpawn({ lastMessage: '{"summary":"s","findings":[]}' }, calls), env: env({ CLI_REPO_DIR: repo }) })
    await provider.completeStructured('SYS', 'user', SCHEMA, OPTS)
    const { args, stdin } = calls[0]
    expect(args[args.indexOf('-C') + 1]).toBe(repo)
    expect(args).not.toContain('--skip-git-repo-check')
    expect(stdin).toContain('Repository access overrides the diff-only rules above.')
    expect(stdin).toContain('open the cited file to verify a location before calling a finding unverifiable')
  })

  it('rejects a CLI_REPO_DIR that is not a directory without spawning', async () => {
    const calls: Call[] = []
    const provider = new CodexCliProvider({ spawn: fakeSpawn({}, calls), env: env({ CLI_REPO_DIR: 'Z:/does/not/exist' }) })
    await expect(provider.complete('S', 'u', OPTS)).rejects.toThrow(/not a directory/)
    expect(calls).toHaveLength(0)
  })

  it('complete() uses no output schema and returns the file as text', async () => {
    const calls: Call[] = []
    const provider = new CodexCliProvider({ spawn: fakeSpawn({ lastMessage: 'plain answer' }, calls), env: env() })
    const { text, usage } = await provider.complete('S', 'u', OPTS)
    expect(text).toBe('plain answer')
    expect(calls[0].args).not.toContain('--output-schema')
    expect(calls[0].args.some(a => a.startsWith('model_reasoning_effort'))).toBe(false)
    expect(usage).toMatchObject({ input_tokens: 0, output_tokens: 0, cost_usd: 0 })
  })

  it.each([['max', 'xhigh'], ['xhigh', 'xhigh'], ['low', 'low'], ['Medium', 'medium']])('maps effort %s to %s', async (given, expected) => {
    const calls: Call[] = []
    await new CodexCliProvider({ spawn: fakeSpawn({ lastMessage: 'x' }, calls), env: env() }).complete('S', 'u', { ...OPTS, effort: given })
    expect(calls[0].args).toContain(`model_reasoning_effort=${expected}`)
  })

  it('throws on an unknown effort before spawning', async () => {
    const calls: Call[] = []
    await expect(new CodexCliProvider({ spawn: fakeSpawn({}, calls), env: env() }).complete('S', 'u', { ...OPTS, effort: 'turbo' })).rejects.toThrow(/Unsupported effort "turbo"/)
    expect(calls).toHaveLength(0)
  })

  it('fails on malformed JSON, carrying usage', async () => {
    const provider = new CodexCliProvider({ spawn: fakeSpawn({ lastMessage: '{not json', events: [{ type: 'turn.completed', usage: { input_tokens: 7, output_tokens: 3 } }] }), env: env() })
    const err = await provider.completeStructured('S', 'u', SCHEMA, OPTS).catch(e => e)
    expect(err.message).toMatch(/malformed JSON/)
    expect(err.usage.input_tokens).toBe(7)
  })

  it('fails when a required field is missing in the original schema', async () => {
    const provider = new CodexCliProvider({ spawn: fakeSpawn({ lastMessage: '{"summary":"s","findings":[{"file":"a"}]}' }), env: env() })
    await expect(provider.completeStructured('S', 'u', SCHEMA, OPTS)).rejects.toThrow(/missing findings\[0\]\.severity/)
  })

  it('reports the last error event on a non-zero exit', async () => {
    const provider = new CodexCliProvider({ spawn: fakeSpawn({ code: 1, events: [{ type: 'error', message: 'first' }, { type: 'turn.failed', error: { message: 'not logged in' } }] }), env: env() })
    await expect(provider.complete('S', 'u', OPTS)).rejects.toThrow(/exited with code 1: not logged in/)
  })

  it('falls back to the stderr tail when no error event arrived', async () => {
    const provider = new CodexCliProvider({ spawn: fakeSpawn({ code: 2, stderr: 'boom on stderr' }), env: env() })
    await expect(provider.complete('S', 'u', OPTS)).rejects.toThrow(/exited with code 2: boom on stderr/)
  })

  it('fails when codex exits 0 without writing the final message', async () => {
    const provider = new CodexCliProvider({ spawn: fakeSpawn({}), env: env() })
    await expect(provider.complete('S', 'u', OPTS)).rejects.toThrow(/wrote no final message/)
  })

  it('names the binary and CODEX_CLI_PATH when it is missing', async () => {
    const error = Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' }) as NodeJS.ErrnoException
    const provider = new CodexCliProvider({ spawn: fakeSpawn({ error }), env: env() })
    await expect(provider.complete('S', 'u', OPTS)).rejects.toThrow(/Codex CLI not found at "codex".*CODEX_CLI_PATH/)
  })

  it('kills the process tree and rejects when the call times out', async () => {
    const killed: ChildProcess[] = []
    const calls: Call[] = []
    const provider = new CodexCliProvider({ spawn: fakeSpawn({ hang: true }, calls), env: env({ CLI_CALL_TIMEOUT_SECONDS: '0.05' }), killTree: c => { killed.push(c) } })
    await expect(provider.complete('S', 'u', OPTS)).rejects.toThrow(/timed out after 0\.05s/)
    expect(killed).toHaveLength(1)
    expect(existsSync(dirname(calls[0].outFile))).toBe(false)
  })

  it('writes the prompt, timestamped events and stderr per call when CLI_DEBUG_DIR is set', async () => {
    const debugDir = mkdtempSync(join(tmpdir(), 'codex-debug-test-'))
    try {
      const calls: Call[] = []
      const provider = new CodexCliProvider({ spawn: fakeSpawn({ lastMessage: 'x', stderr: 'warn line', events: [{ type: 'turn.started' }] }, calls), env: env({ CLI_DEBUG_DIR: debugDir }) })
      await provider.complete('SYS', 'u', { ...OPTS, model: 'org/gpt test' })
      expect(calls[0].options.env?.RUST_LOG).toBe('info')
      const files = readdirSync(debugDir).sort()
      expect(files).toHaveLength(3)
      expect(files.every(f => /-\d+-org_gpt_test\.(events\.log|prompt\.md|stderr\.log)$/.test(f))).toBe(true)
      const read = (suffix: string): string => readFileSync(join(debugDir, files.find(f => f.endsWith(suffix))!), 'utf-8')
      expect(read('.prompt.md')).toBe('# Instructions\n\nSYS\n\n# Input\n\nu\n')
      expect(read('.events.log')).toMatch(/^\d+\.\d\t\{"type":"turn\.started"\}\n\d+\.\d\t# exit 0\n$/)
      expect(read('.stderr.log')).toBe('warn line')
    } finally {
      rmSync(debugDir, { recursive: true, force: true })
    }
  })

  it('marks a timed-out call in the debug events log', async () => {
    const debugDir = mkdtempSync(join(tmpdir(), 'codex-debug-test-'))
    try {
      const provider = new CodexCliProvider({ spawn: fakeSpawn({ hang: true }), env: env({ CLI_DEBUG_DIR: debugDir, CLI_CALL_TIMEOUT_SECONDS: '0.05' }), killTree: () => {} })
      await expect(provider.complete('S', 'u', OPTS)).rejects.toThrow(/timed out/)
      const events = readdirSync(debugDir).find(f => f.endsWith('.events.log'))!
      expect(readFileSync(join(debugDir, events), 'utf-8')).toMatch(/\t# timed out\n$/)
    } finally {
      rmSync(debugDir, { recursive: true, force: true })
    }
  })

  const sequence = (specs: FakeSpec[], calls: Call[]): SpawnFn => {
    let i = 0
    return (command, args, options) => fakeSpawn(command === 'taskkill' ? {} : specs[i++] ?? specs[specs.length - 1], calls)(command, args, options)
  }

  it('kills a call that sends no events for CLI_IDLE_TIMEOUT_SECONDS and retries it once', async () => {
    const calls: Call[] = []
    const killed: ChildProcess[] = []
    const ok = { lastMessage: 'answer', events: [{ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }] }
    const provider = new CodexCliProvider({ spawn: sequence([{ hang: true }, ok], calls), env: env({ CLI_IDLE_TIMEOUT_SECONDS: '0.05' }), killTree: c => { killed.push(c) } })
    const { text, usage } = await provider.complete('S', 'u', OPTS)
    expect(text).toBe('answer')
    expect(calls).toHaveLength(2)
    expect(killed).toHaveLength(1)
    expect(usage).toMatchObject({ input_tokens: 10, output_tokens: 5, cost_usd: 0 })
    expect(usage.attempts).toHaveLength(2)
  })

  it('does not re-arm the idle watchdog for output that arrives after the call was killed', async () => {
    const killed: ChildProcess[] = []
    const killTree = (c: ChildProcess): void => { killed.push(c); c.stdout?.emit('data', '{"type":"late"}\n') }
    const provider = new CodexCliProvider({ spawn: fakeSpawn({ hang: true }), env: env({ CLI_CALL_TIMEOUT_SECONDS: '0.05', CLI_IDLE_TIMEOUT_SECONDS: '0.1' }), killTree })
    await expect(provider.complete('S', 'u', OPTS)).rejects.toThrow(/timed out after 0\.05s/)
    await new Promise(r => setTimeout(r, 200))
    expect(killed).toHaveLength(1)
  })

  it('fails when the retry stalls too', async () => {
    const calls: Call[] = []
    const provider = new CodexCliProvider({ spawn: sequence([{ hang: true }], calls), env: env({ CLI_IDLE_TIMEOUT_SECONDS: '0.05' }), killTree: () => {} })
    await expect(provider.complete('S', 'u', OPTS)).rejects.toThrow(/sent no events for 0\.05s \(CLI_IDLE_TIMEOUT_SECONDS\)/)
    expect(calls).toHaveLength(2)
  })

  it('does not retry a call that fails for another reason', async () => {
    const calls: Call[] = []
    const provider = new CodexCliProvider({ spawn: sequence([{ code: 1, stderr: 'boom' }, { lastMessage: 'x' }], calls), env: env({ CLI_IDLE_TIMEOUT_SECONDS: '0.05' }) })
    await expect(provider.complete('S', 'u', OPTS)).rejects.toThrow(/exited with code 1: boom/)
    expect(calls).toHaveLength(1)
  })

  it('CLI_IDLE_TIMEOUT_SECONDS=0 turns the watchdog off', async () => {
    const calls: Call[] = []
    const provider = new CodexCliProvider({ spawn: sequence([{ hang: true }], calls), env: env({ CLI_IDLE_TIMEOUT_SECONDS: '0', CLI_CALL_TIMEOUT_SECONDS: '0.1' }), killTree: () => {} })
    await expect(provider.complete('S', 'u', OPTS)).rejects.toThrow(/timed out after 0\.1s/)
    expect(calls).toHaveLength(1)
  })

  it('kills the tree with taskkill on win32', async () => {
    const calls: Call[] = []
    const provider = new CodexCliProvider({ spawn: fakeSpawn({ hang: true }, calls), platform: 'win32', env: env({ CLI_CALL_TIMEOUT_SECONDS: '0.05' }) })
    await expect(provider.complete('S', 'u', OPTS)).rejects.toThrow(/timed out/)
    const kill = calls.find(c => c.command === 'taskkill')
    expect(kill?.args).toEqual(['/PID', '4242', '/T', '/F'])
    expect(calls[0].options.detached).toBeUndefined()
  })

  it('aborts with DeadlineAbortError when the signal fires', async () => {
    const killed: ChildProcess[] = []
    const ac = new AbortController()
    const provider = new CodexCliProvider({ spawn: fakeSpawn({ hang: true }), env: env(), killTree: c => { killed.push(c) } })
    const pending = provider.complete('S', 'u', { ...OPTS, signal: ac.signal })
    setTimeout(() => ac.abort(), 20)
    await expect(pending).rejects.toBeInstanceOf(DeadlineAbortError)
    expect(killed).toHaveLength(1)
  })
})
