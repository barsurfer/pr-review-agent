import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { execFileSync } from 'child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

interface Inputs { diff: string; diffPath: string; prJsonPath: string; baseRef: string; pr: { title: string; body: string; base: string; head: string; nwo: string; pr_number: number } }
interface ScriptModule {
  prepareInputs(o: { repo: string; base?: string; outDir: string }): Inputs
  assertCleanTree(repo: string): void
  assertModels(values: Record<string, unknown>, env?: Record<string, string>): void
  buildAgentEnv(o: { values: Record<string, unknown>; repo: string; outDir: string; inputs: Inputs; source?: Record<string, string> }): Record<string, string>
  parseUsageRecord(log: string): { action: string; error: { message: string } | null } | null
  renderFindings(report: unknown, o: { baseRef: string; head: string }): string
  readFindings(path: string): { findings: unknown[] }
  main(argv: string[]): Promise<number>
}

let script: ScriptModule
let root: string
let repo: string

const git = (...args: string[]): string => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' })

beforeAll(async () => {
  script = await import(new URL('../../scripts/local-review.mjs', import.meta.url).href)
  root = mkdtempSync(join(tmpdir(), 'local-review-test-'))
  repo = join(root, 'repo')
  mkdirSync(repo)
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 't@example.com'); git('config', 'user.name', 't')
  git('config', 'commit.gpgsign', 'false')
  writeFileSync(join(repo, 'a.txt'), 'one\n')
  git('add', 'a.txt'); git('commit', '-q', '-m', 'base commit')
  git('checkout', '-q', '-b', 'topic')
  writeFileSync(join(repo, 'a.txt'), 'one\ntwo\n')
  writeFileSync(join(repo, 'é ünï.txt'), 'x\n')
  git('add', '-A'); git('commit', '-q', '-m', 'add two', '-m', 'longer body')
  writeFileSync(join(repo, 'b.txt'), 'b\n')
  git('add', 'b.txt'); git('commit', '-q', '-m', 'add b')
})

afterAll(() => { rmSync(root, { recursive: true, force: true }) })

describe('prepareInputs', () => {
  it('writes the diff and pr.json from the merge base to HEAD', () => {
    const out = join(root, 'out1')
    const inputs = script.prepareInputs({ repo, outDir: out })
    expect(inputs.baseRef).toBe('main')
    expect(inputs.diff).toContain('diff --git a/a.txt b/a.txt')
    expect(inputs.diff).toContain('diff --git a/b.txt b/b.txt')
    expect(readFileSync(inputs.diffPath, 'utf8')).toBe(inputs.diff)
    const pr = JSON.parse(readFileSync(inputs.prJsonPath, 'utf8'))
    expect(pr.title).toBe('add b')
    expect(pr.body).toContain('longer body')
    expect(pr.body).toContain('add b')
    expect(pr.base).toBe(git('rev-parse', 'main').trim())
    expect(pr.head).toBe(git('rev-parse', 'HEAD').trim())
    expect(pr.nwo).toBe('local/repo')
  })

  it('keeps the a/ b/ prefixes and unquoted paths under hostile git config', () => {
    git('config', 'diff.noprefix', 'true')
    git('config', 'diff.mnemonicPrefix', 'true')
    git('config', 'core.quotePath', 'true')
    try {
      const diff = script.prepareInputs({ repo, outDir: join(root, 'out2') }).diff
      expect(diff).toContain('diff --git a/a.txt b/a.txt')
      expect(diff).toContain('--- a/a.txt')
      expect(diff).toContain('+++ b/a.txt')
      expect(diff).toContain('b/é ünï.txt')
      expect(diff).not.toMatch(/\\3\d\d/)
    } finally {
      git('config', '--unset', 'diff.noprefix'); git('config', '--unset', 'diff.mnemonicPrefix'); git('config', '--unset', 'core.quotePath')
    }
  })

  it('honours an explicit --base', () => {
    const inputs = script.prepareInputs({ repo, base: 'HEAD~1', outDir: join(root, 'out3') })
    expect(inputs.diff).not.toContain('a.txt')
    expect(inputs.diff).toContain('b.txt')
  })

  it('refuses a dirty tree and a non-repo', () => {
    writeFileSync(join(repo, 'a.txt'), 'dirty\n')
    try {
      expect(() => script.assertCleanTree(repo)).toThrow(/uncommitted changes/)
      expect(() => script.prepareInputs({ repo, outDir: join(root, 'out4') })).toThrow(/commit or stash/)
    } finally {
      git('checkout', '--', 'a.txt')
    }
    expect(() => script.assertCleanTree(root)).toThrow(/not a git work tree/)
  })

  it('ignores untracked files in the clean-tree check', () => {
    writeFileSync(join(repo, 'untracked.txt'), 'u\n')
    expect(() => script.assertCleanTree(repo)).not.toThrow()
    rmSync(join(repo, 'untracked.txt'))
  })
})

describe('model checks', () => {
  it('refuses a missing reviewer or judge model before anything else', () => {
    expect(() => script.assertModels({ 'judge-model': 'j' }, {})).toThrow(/explicit reviewer and judge model/)
    expect(() => script.assertModels({ model: 'm' }, {})).toThrow(/explicit reviewer and judge model/)
    expect(() => script.assertModels({ model: 'm', 'judge-model': 'j' }, {})).not.toThrow()
  })

  it('takes the models from REVIEW_MODEL / JUDGE_MODEL, then the old names, and ignores empty values', () => {
    expect(() => script.assertModels({}, { REVIEW_MODEL: 'm', JUDGE_MODEL: 'j' })).not.toThrow()
    expect(() => script.assertModels({}, { CLAUDE_MODEL: 'm', JUDGING_MODEL: 'j' })).not.toThrow()
    expect(() => script.assertModels({}, { REVIEW_MODEL: '', JUDGE_MODEL: 'j' })).toThrow(/explicit reviewer and judge model/)
  })

  it('main refuses before running the agent when a model is missing', async () => {
    await expect(script.main(['--repo', repo, '--model', 'm'])).rejects.toThrow(/explicit reviewer and judge model/)
  })
})

describe('buildAgentEnv', () => {
  const values = { model: 'm1', 'judge-model': 'j1', effort: 'high', lenses: 'rel', 'second-look': true }

  it('sets the explicit run env and passes no API keys or stray agent settings', () => {
    const inputs = script.prepareInputs({ repo, outDir: join(root, 'out5') })
    const env = script.buildAgentEnv({
      values, repo, outDir: join(root, 'out5'), inputs,
      source: { PATH: '/bin', Path: 'x', OPENAI_API_KEY: 'k', ANTHROPIC_API_KEY: 'k', OPENROUTER_API_KEY: 'k', ENABLE_HIGH_IMPACT: 'true', MAX_CHANGED_LINES: '5', CODEX_HOME: '/h', CLI_IDLE_TIMEOUT_SECONDS: '0' },
    })
    expect(env).toMatchObject({
      LLM_PROVIDER: 'codex-cli', VCS_PROVIDER: 'reviewbench', REVIEW_MODEL: 'm1', JUDGE_MODEL: 'j1', REVIEW_EFFORT: 'high', CLI_IDLE_TIMEOUT_SECONDS: '0',
      MODEL_CONTEXT_TOKENS: '1000000', BENCHMARK_DEADLINE_SECONDS: '7200', ENABLE_PROMPT_CACHE: 'false', ENABLE_HIGH_IMPACT: 'false',
      ENABLE_BUNDLED_REVIEW: 'false', ENABLE_INLINE_REVIEWS: 'false', ENABLE_SECOND_LOOK: 'true', ENABLE_BREADTH_REVIEW: 'false', ENABLE_LENSES: 'true', LENSES: 'rel',
      PATH: '/bin', CODEX_HOME: '/h', RB_PR_NUMBER: '1',
    })
    expect(env.CLI_REPO_DIR).toBe(resolve(repo))
    expect(env.RB_DIFF).toBe(inputs.diffPath)
    for (const k of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY', 'MAX_CHANGED_LINES', 'CLAUDE_MODEL', 'JUDGING_MODEL']) expect(env).not.toHaveProperty(k)
    expect(env).not.toHaveProperty('JUDGE_EFFORT')
    expect(env).not.toHaveProperty('CLI_DEBUG_DIR')
  })

  it('points CLI_DEBUG_DIR into the out dir with --debug', () => {
    const outDir = join(root, 'out6')
    const inputs = script.prepareInputs({ repo, outDir })
    const env = script.buildAgentEnv({ values: { ...values, debug: true }, repo, outDir, inputs, source: { PATH: '/bin' } })
    expect(env.CLI_DEBUG_DIR).toBe(join(outDir, 'codex-debug'))
  })
})

describe('network canary wiring', () => {
  it('turns the canary on unless --no-canary, whatever the shell says', () => {
    const inputs = script.prepareInputs({ repo, outDir: join(root, 'out-canary') })
    const build = (values: Record<string, unknown>) => script.buildAgentEnv({ values, repo, outDir: join(root, 'out-canary'), inputs, source: { PATH: '/bin', CLI_NETWORK_CANARY: 'false' } })
    expect(build({ model: 'm', 'judge-model': 'j' }).CLI_NETWORK_CANARY).toBe('true')
    expect(build({ model: 'm', 'judge-model': 'j', 'no-canary': true }).CLI_NETWORK_CANARY).toBe('false')
  })

  it('says so in the output header when the review was diff-only', () => {
    const meta = { baseRef: 'main', head: 'abcdef0123456789' }
    expect(script.renderFindings({ findings: [] }, { ...meta, diffOnly: true } as never)).toContain('could not open repo files')
    expect(script.renderFindings({ findings: [] }, meta)).not.toContain('could not open repo files')
  })
})

describe('renderFindings', () => {
  it('renders findings and the empty case', () => {
    const meta = { baseRef: 'main', head: 'abcdef0123456789' }
    expect(script.renderFindings({ findings: [] }, meta)).toContain('No findings.')
    const md = script.renderFindings({ findings: [{ file: 'a.ts', start_line: 3, end_line: 5, message: 'Bug: bad', proposal: 'fix it' }] }, meta)
    expect(md).toContain('## 1. a.ts:3-5')
    expect(md).toContain('Bug: bad')
    expect(md).toContain('Proposed fix: fix it')
  })
})

describe('readFindings', () => {
  it('fails instead of reporting a clean result when findings.json is missing or malformed', () => {
    const dir = join(root, 'findings')
    mkdirSync(dir, { recursive: true })
    expect(() => script.readFindings(join(dir, 'missing.json'))).toThrow(/could not read/)
    writeFileSync(join(dir, 'broken.json'), '{not json')
    expect(() => script.readFindings(join(dir, 'broken.json'))).toThrow(/could not read/)
    writeFileSync(join(dir, 'shape.json'), '{"summary":"x"}')
    expect(() => script.readFindings(join(dir, 'shape.json'))).toThrow(/no findings array/)
    writeFileSync(join(dir, 'ok.json'), '{"findings":[]}')
    expect(script.readFindings(join(dir, 'ok.json'))).toEqual({ findings: [] })
  })
})

describe('parseUsageRecord', () => {
  it('reads the last printed usage dump and ignores what follows it', () => {
    const record = { action: 'ERROR', error: { message: 'boom' }, nested: { a: 1 } }
    const log = ['noise', '=== Usage ===', JSON.stringify({ action: 'old' }, null, 2), 'x', '=== Usage ===', JSON.stringify(record, null, 2), 'Tokens: 1', 'Wrote 0 finding(s)'].join('\n')
    expect(script.parseUsageRecord(log)).toEqual(record)
  })

  it('is null without a dump', () => {
    expect(script.parseUsageRecord('no record here')).toBeNull()
  })
})
