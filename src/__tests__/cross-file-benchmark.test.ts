import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

// The benchmark never sends prior_status, so COMPACT_CROSS_FILE_FIXES must leave every request and every row untouched.
vi.hoisted(() => { process.env.ANTHROPIC_API_KEY ??= 'test-key' })

vi.mock('../config.js', () => ({
  config: {
    llmProvider: 'anthropic',
    vcsProvider: 'bitbucket',
    anthropic: { apiKey: 'test-key', model: 'claude-haiku-5-5', baseUrl: '', maxRetries: 1, maxInputTokens: 250000, maxTokens: 64000 },
    judge: { model: 'claude-haiku-5-5', maxRetries: 1, effort: 'high', policy: { keepMinor: false, keepUnverified: false }, fileContext: false },
    breadth: { enabled: true, model: '', effort: '', minFiles: 1, minUntouched: 0, benchmarkDeadlineSeconds: 840, judgeReserveSeconds: 270 },
    lenses: { enabled: false, list: '', model: '', recommend: false },
    agentIdentity: 'test-bot',
    reply: { maxComments: 5 },
    review: { maxFindings: 0, splitCheck: true, todoScan: true, effort: 'high', enableNitpicks: false, secondLook: true, lineNumbers: true },
    context: { maxFiles: 20, maxFileLines: 500 },
    skipSourceBranches: [], skipTargetBranches: [], onlyTargetBranches: [],
    diffExcludePatterns: ['*.lock'],
    thresholds: { minChangedFiles: 0, maxChangedFiles: 200, minChangedLines: 0, maxChangedLines: 3000 },
    bitbucket: { workspace: '', baseUrl: '', username: '', token: '' },
    azure: { org: '' },
  },
  modelContextWindow: () => 1_000_000,
}))

const completeStructured = vi.fn()
vi.mock('../llm/provider.js', () => ({ createProvider: vi.fn(() => ({ complete: vi.fn(), completeStructured })) }))

import { runBenchmark } from '../benchmark.js'
import { config } from '../config.js'
import { REVIEW_OUTPUT_SCHEMA } from '../review/client.js'
import type { ReviewObject } from '../review/formatter.js'

const cfg = config as any
const BASELINE = structuredClone(cfg)
const usage = { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }

const POOL = 'export class Pool {\n  conns: Conn[] = []\n  get() { return this.conns.pop() }\n  put(c: Conn) { this.conns.push(c) }\n}\n'
const CACHE = 'export const cache = new Map<string, Conn>()\nexport function take(k: string) {\n  return cache.get(k)\n}\n'
const DIFF = [
  'diff --git a/src/pool.ts b/src/pool.ts', 'index 1111111..2222222 100644', '--- a/src/pool.ts', '+++ b/src/pool.ts', '@@ -1,3 +1,6 @@',
  ' export class Pool {', '+  conns: Conn[] = []', '+  get() { return this.conns.pop() }', '+  put(c: Conn) { this.conns.push(c) }', ' }',
  'diff --git a/src/cache.ts b/src/cache.ts', 'new file mode 100644', 'index 0000000..3333333', '--- /dev/null', '+++ b/src/cache.ts', '@@ -0,0 +1,4 @@',
  '+export const cache = new Map<string, Conn>()', '+export function take(k: string) {', '+  return cache.get(k)', '+}', '',
].join('\n')
const REVIEW: ReviewObject = {
  summary: 'Adds a pool and a cache.', behavioral_diff: [], production_risk: [], unresolved_questions: [],
  findings: [{ severity: 'MEDIUM', title: 'Race on conns', file: 'src/pool.ts', lines: '2-3', body: 'get/put mutate conns without a lock.' }],
}

function respond() {
  completeStructured.mockImplementation(async (_system: string, user: string, schema: any) => {
    if (schema === REVIEW_OUTPUT_SCHEMA) return { object: REVIEW, usage }
    if (schema.properties.decisions) {
      const ids = [...user.matchAll(/\[(c\d+)\]/g)].map(m => m[1])
      return { object: { decisions: ids.map(id => ({ candidate_id: id, reason_category: 'validated', evidence: 'src/pool.ts:2', note: 'ok', score: 8 })), summary: 'S', behavioral_diff: [], production_risk: [], unresolved_questions: [], merge_confidence: 70 }, usage }
    }
    return { object: { findings: [{ severity: 'LOW', title: 'Dead branch', file: 'src/pool.ts', lines: '4', body: 'Never taken.' }] }, usage }
  })
}

function prFixture(): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), 'rb-xf-'))
  const repo = join(dir, 'repo')
  mkdirSync(join(repo, 'src'), { recursive: true })
  writeFileSync(join(repo, 'src/pool.ts'), POOL)
  writeFileSync(join(repo, 'src/cache.ts'), CACHE)
  writeFileSync(join(dir, 'diff.patch'), DIFF)
  writeFileSync(join(dir, 'pr.json'), JSON.stringify({ repo: 'https://github.com/owner/repo', pr_number: 7, base: 'b'.repeat(40), head: 'a'.repeat(40), nwo: 'owner/repo', title: 'Pool', body: 'Pool and cache.' }))
  return {
    RB_NWO: 'owner/repo', RB_PR_NUMBER: '7', RB_BASE: 'b'.repeat(40), RB_HEAD: 'a'.repeat(40), RB_AGENT: 'my-agent',
    RB_REPO: repo, RB_DIFF: join(dir, 'diff.patch'), RB_PR_JSON: join(dir, 'pr.json'), RB_OUT: join(dir, 'out', 'findings.json'),
  }
}

const logSpy = vi.spyOn(console, 'log')
const warnSpy = vi.spyOn(console, 'warn')
beforeEach(() => { logSpy.mockImplementation(() => {}); warnSpy.mockImplementation(() => {}) })
afterEach(() => { process.exitCode = undefined })

async function run(setting: boolean | undefined) {
  for (const k of Object.keys(cfg)) delete cfg[k]
  Object.assign(cfg, structuredClone(BASELINE))
  if (setting !== undefined) cfg.review.compactCrossFileFixes = setting
  completeStructured.mockReset()
  respond()
  const env = prFixture()
  await runBenchmark(env)
  return { requests: JSON.stringify(completeStructured.mock.calls), rows: readFileSync(env.RB_OUT, 'utf-8'), calls: completeStructured.mock.calls }
}

describe('COMPACT_CROSS_FILE_FIXES in the benchmark', () => {
  it('reviewer, judge and pass requests and the findings file are byte-identical with the setting unset, false and true', async () => {
    const unset = await run(undefined)
    const off = await run(false)
    const on = await run(true)
    expect(unset.calls.length).toBeGreaterThanOrEqual(3)
    expect(off.requests).toBe(unset.requests)
    expect(on.requests).toBe(unset.requests)
    expect(on.rows).toBe(unset.rows)
    for (const [system, user, schema] of on.calls) {
      expect(`${system}${user}${JSON.stringify(schema)}`).not.toMatch(/PRIOR FINDING STATUS|prior_status|evidence_file|CROSS-FILE FIXED CLAIMS/)
    }
  })
})
