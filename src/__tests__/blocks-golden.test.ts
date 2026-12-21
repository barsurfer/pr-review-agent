import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const cfg = vi.hoisted(() => ({
  llmProvider: 'anthropic',
  vcsProvider: 'bitbucket',
  llmApiKey: 'k',
  agentIdentity: 'review-bot',
  anthropic: { model: 'claude-sonnet-5-5', maxRetries: 1, maxInputTokens: 250000, maxTokens: 64000, extraPassMaxTokens: 0 },
  judge: { model: 'claude-haiku-5-5', maxRetries: 1, effort: '', policy: { keepMinor: true, keepUnverified: true }, fileContext: false, suggestedFixes: false },
  breadth: { enabled: false, model: '', effort: '', minFiles: 1, minUntouched: 0, benchmarkDeadlineSeconds: 840, judgeReserveSeconds: 270, passDeadline: false },
  lenses: { enabled: false, list: 'rel', model: '', recommend: false, sections: '', everyReview: true },
  reply: { maxComments: 5, maxFindingReplies: 5, model: 'claude-haiku-5-5', skipDirectedElsewhere: false } as Record<string, unknown>,
  review: {
    inlineReviews: false, inlineLowThreads: false, inlineAgentAccountId: '', inlineHide: [] as string[],
    maxFindings: 0, splitCheck: false, todoScan: false, effort: '', enableNitpicks: false, secondLook: false, lineNumbers: false, promptCache: false,
    targetMergeCheck: false, bundledReview: false, maxBundles: 8, cachedPassEffort: '',
  } as Record<string, unknown>,
  context: { maxFiles: 20, maxFileLines: 500 },
  skipSourceBranches: [] as string[], skipTargetBranches: [] as string[], onlyTargetBranches: [] as string[],
  trigger: { event: '', commentAuthor: '', ignoreCommentAuthors: [] as string[] },
  diffExcludePatterns: [] as string[],
  thresholds: { minChangedFiles: 0, maxChangedFiles: 200, minChangedLines: 0, maxChangedLines: 3000 },
  bitbucket: { workspace: 'test', baseUrl: '', username: 'bot', token: 'x' },
  azure: { baseUrl: 'https://dev.azure.com', org: 'org', project: 'proj', pat: 'pat', accessToken: '' },
  usageRecordFile: '',
}))
vi.mock('../config.js', () => ({ config: cfg, modelContextWindow: () => 1_000_000 }))
vi.mock('../prompt/loader.js', () => ({ loadPrompt: vi.fn() }))
vi.mock('../context/fetcher.js', () => ({ fetchContext: vi.fn() }))
vi.mock('../review/usage.js', async importOriginal => ({ ...(await importOriginal() as object), logUsageRecord: vi.fn(), getBuildCommit: () => 'blocks-golden-build', getAgentVersion: () => '0.0.78' }))
const real = await vi.importActual<typeof import('../review/usage.js')>('../review/usage.js')
const completeStructured = vi.fn()
const complete = vi.fn()
vi.mock('../llm/provider.js', () => ({ createProvider: vi.fn(() => ({ complete, completeStructured })) }))
const { clientMock } = vi.hoisted(() => ({ clientMock: { get: vi.fn(), post: vi.fn(), patch: vi.fn() } }))
vi.mock('axios', () => ({ default: { create: vi.fn(() => clientMock), isAxiosError: (e: any) => Boolean(e && e.isAxiosError) } }))

import { review } from '../review/index.js'
import { ContentFilterError } from '../llm/shared.js'
import { loadPrompt } from '../prompt/loader.js'
import { fetchContext } from '../context/fetcher.js'
import { getAgentVersion, getBuildCommit } from '../review/usage.js'
import type { ReviewObject } from '../review/formatter.js'
import { AzureDevOpsAdapter } from '../vcs/azure.js'
import { FakeAzure, sha } from '../vcs/__tests__/azure-fake.js'
import { makeFake, HEAD, type Fake } from '../inline/__tests__/fake-bitbucket.js'
import { BlockFormat } from '../render/finding-parser.js'
import type { VCSAdapter } from '../vcs/adapter.js'
import { fileURLToPath } from 'url'

// Recorded once on feat/finding-format with the block format and pinned in tmp/finding-format/pins.sha256; it must never be re-recorded.
const DIR = new URL('./__fixtures__/blocks-golden/', import.meta.url)
const HEAD_B = 'b'.repeat(12) + '0'.repeat(28)

const bulk = (path: string, n: number): string => [
  `diff --git a/${path} b/${path}`, 'new file mode 100644', 'index 0000000..1111111', '--- /dev/null', `+++ b/${path}`, `@@ -0,0 +1,${n} @@`,
  ...Array.from({ length: n }, (_, i) => `+export const ${path.replace(/\W/g, '_')}_${i} = ${i}`), '',
].join('\n')
const PATHS = ['src/one.ts', 'src/two.ts', 'src/three.ts']
const DIFF = PATHS.map(p => bulk(p, 40)).join('')
const BIG_DIFF = PATHS.map(p => bulk(p, 120)).join('')
const DELTA = ['diff --git a/src/one.ts b/src/one.ts', 'index 1111111..2222222 100644', '--- a/src/one.ts', '+++ b/src/one.ts', '@@ -30,1 +30,1 @@', '-x', '+y', ''].join('\n')
const FILES = PATHS.map(path => ({ path, status: 'added' }))
const lines = (tag: string, n = 40, pad = ''): string => Array.from({ length: n }, (_, i) => `${tag} ${i}${pad}`).join('\n') + '\n'

type F = ReviewObject['findings'][number]
const POOL: F = { severity: 'HIGH', title: 'Pool leaks connections', file: 'src/one.ts', lines: '5', body: 'Connections are never released. Call pool.release() in a finally block.' }
const INPUT: F = { severity: 'MEDIUM', title: '<input> lacks a label', file: 'src/two.ts', lines: '10', body: 'The <div> wrapper never closes.' }
const NITS: F = { severity: 'LOW', title: 'Inconsistent naming', file: 'src/two.ts', lines: '20', body: 'Mixed naming styles.' }
const RACE: F = { severity: 'HIGH', title: 'Race in token refresh', file: 'src/three.ts', lines: '15', body: 'Two refreshes can interleave.' }

const plain = { input_tokens: 1000, output_tokens: 500 }
const object = (findings: F[]): ReviewObject => ({ summary: 'A change.', findings, behavioral_diff: [], production_risk: [], unresolved_questions: [], delta_stats: { resolved: 0, still_open: 0, new_findings: findings.length } })

let found: F[] = []
let withFixes = false
let failBundle = 0
let reviewCalls = 0

function respond(): void {
  completeStructured.mockImplementation(async (_system: string, user: unknown, schema: any) => {
    const props = schema?.properties ?? {}
    if (props.decisions) {
      const ids = [...String(user).matchAll(/\[(c\d+)\]/g)].map(m => m[1])
      return {
        object: {
          decisions: ids.map((id, i) => ({
            candidate_id: id, reason_category: 'validated', evidence: 'src/one.ts:5', note: 'ok', score: 8,
            ...(withFixes && i === 0 ? { proposal: 'pool.release()', body_without_fix: 'Connections are never released.' } : {}),
          })),
          summary: 'A judged summary long enough.', behavioral_diff: [], production_risk: [], unresolved_questions: [], merge_confidence: 70,
        },
        usage: plain,
      }
    }
    if (props.summary) {
      reviewCalls++
      if (failBundle && reviewCalls === failBundle) throw new ContentFilterError({ signal: 'native_refusal', nativeFinishReason: 'refusal', usage: { input_tokens: 100, output_tokens: 0, cost_usd: 0.001 } })
      return { object: object(found), usage: plain }
    }
    if ('findings' in props) return { object: { findings: [] }, usage: plain }
    throw new Error('unexpected model call')
  })
  complete.mockResolvedValue({ text: 'ok', usage: plain })
}

const scrub = (s: string) => [getBuildCommit(), real.getBuildCommit()].reduce((a, c) => a.split(c).join('<build>'), s).split(getAgentVersion()).join('<version>').split(real.getAgentVersion()).join('<version>')
const logSpy = vi.spyOn(console, 'log')
const warnSpy = vi.spyOn(console, 'warn')

interface Posted { kind: string; body: string }
const out: { comments: Posted[]; logs: string[] } = { comments: [], logs: [] }

async function run(adapter: VCSAdapter, force: 'off' | 'clean' | 're-review' = 'off'): Promise<void> {
  const from = logSpy.mock.calls.length
  await review(adapter, '7', false, undefined, force, false, 'repo')
  for (const c of logSpy.mock.calls.slice(from)) {
    const line = String(c[0])
    if (/^ {2}(Finding ids|Posted format|Thread root format):/.test(line)) out.logs.push(line.trim())
  }
}

// A classic Bitbucket PR that keeps what it is sent, so a re-review sees the previous review the way production does.
function classicBitbucket(): { adapter: VCSAdapter; head: { value: string } } {
  const head = { value: HEAD }
  const posted: Array<{ id: string; body: string; createdOn: string }> = []
  const adapter = {
    getPullRequestInfo: vi.fn(async () => ({ id: '7', title: 'A change', description: '', author: 'dev', sourceBranch: 'feature/x', targetBranch: 'main', sourceCommit: head.value })),
    getDiff: vi.fn(async () => (big ? BIG_DIFF : DIFF)),
    getChangedFiles: vi.fn(async () => FILES),
    getFileContent: vi.fn(async () => ''),
    getRepoFileContent: vi.fn(async () => null),
    postComment: vi.fn(async (_id: string, body: string) => {
      posted.push({ id: String(posted.length + 1), body, createdOn: `2026-01-01T00:00:0${posted.length + 1}Z` })
      out.comments.push({ kind: 'review', body })
    }),
    getPreviousReviewComments: vi.fn(async () => posted.map(p => ({ ...p, resolved: false }))),
    getRepliesToReviewComments: vi.fn().mockResolvedValue({ replies: [], agentReplyCount: 0 }),
    postReply: vi.fn(),
    getCommitDiff: vi.fn(async () => DELTA),
  } as unknown as VCSAdapter
  return { adapter, head }
}

let big = false
let fake: FakeAzure
let azure: AzureDevOpsAdapter
const M0 = sha(1), F1 = sha(2), F2 = sha(3)

const collectAzure = (): void => {
  for (const t of fake.threads) for (const c of t.comments) out.comments.push({ kind: `thread ${t.id} comment ${c.id}`, body: c.content })
}

type Scenario = (vcs: 'bitbucket' | 'azure') => Promise<void>

async function twice(vcs: 'bitbucket' | 'azure', second: () => void, ...later: F[][]): Promise<void> {
  if (vcs === 'bitbucket') {
    const { adapter, head } = classicBitbucket()
    await run(adapter)
    head.value = HEAD_B
    second()
    found = later[0]
    await run(adapter)
    return
  }
  await run(azure)
  fake.pr.lastMergeSourceCommit = F2
  second()
  found = later[0]
  await run(azure)
  collectAzure()
}

async function once(vcs: 'bitbucket' | 'azure'): Promise<void> {
  if (vcs === 'bitbucket') { await run(classicBitbucket().adapter); return }
  await run(azure)
  collectAzure()
}

const CLASSIC: Record<string, Scenario> = {
  'first-review': async vcs => { found = [NITS, INPUT, POOL]; await once(vcs) },
  're-review': async vcs => { found = [NITS, INPUT, POOL]; await twice(vcs, () => {}, [POOL, RACE]) },
  'fixes-with-fix-free-body': async vcs => { withFixes = true; cfg.judge.suggestedFixes = true; found = [POOL, INPUT]; await once(vcs) },
  bundled: async vcs => {
    cfg.review.bundledReview = true
    cfg.anthropic.maxInputTokens = 2600
    big = true
    failBundle = 2
    found = [POOL, INPUT]
    if (vcs === 'azure') {
      const pad = ' ' + 'x'.repeat(40)
      const base = { 'src/one.ts': lines('one', 120, pad), 'src/two.ts': lines('two', 120, pad), 'src/three.ts': lines('three', 120, pad) }
      fake.add(F1, [M0], base)
    }
    await once(vcs)
  },
}

let bb: Fake

async function threadsReview(): Promise<void> {
  Object.assign(cfg.review, { inlineReviews: true, inlineView: 'threads' })
  withFixes = true
  cfg.judge.suggestedFixes = true
  found = [POOL, INPUT]
  await run(bb.adapter)
  bb.comments.find(c => c.inline && c.body.includes('lacks a label'))!.resolved = true
  bb.hooks.head = HEAD_B
  found = [POOL, { ...INPUT, severity: 'HIGH' }]
  await run(bb.adapter)
  for (const c of bb.comments) out.comments.push({ kind: c.inline ? `root ${c.id}` : c.parentId ? `reply ${c.id}` : `summary ${c.id}`, body: c.body })
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-01T00:00:00Z') })
  vi.stubEnv('JOB_NAME', '')
  vi.stubEnv('BUILD_NUMBER', '')
  vi.stubEnv('BUILD_URL', '')
  vi.clearAllMocks()
  completeStructured.mockReset()
  complete.mockReset()
  respond()
  found = []
  withFixes = false
  failBundle = 0
  reviewCalls = 0
  big = false
  out.comments = []
  out.logs = []
  fake = new FakeAzure({ lastMergeSourceCommit: F1, lastMergeTargetCommit: M0 })
  const base = { 'src/one.ts': lines('one'), 'src/two.ts': lines('two'), 'src/three.ts': lines('three') }
  fake.add(M0, [], {})
  fake.add(F1, [M0], base)
  fake.add(F2, [F1], { ...base, 'src/one.ts': lines('one').replace('one 5', 'const pool = createPool({ max: 5 })') })
  clientMock.get.mockImplementation(fake.get)
  clientMock.post.mockImplementation(fake.post)
  clientMock.patch.mockImplementation(fake.patch)
  azure = new AzureDevOpsAdapter('https://dev.azure.com', 'org', 'proj', 'pat')
  azure.setRepoSlug('repo')
  bb = makeFake()
  bb.hooks.diff = DIFF
  bb.hooks.files = FILES
  bb.hooks.commitDiff = () => DELTA
  delete cfg.review.inlineView
  Object.assign(cfg.review, { inlineReviews: false, inlineLowThreads: false, inlineAgentAccountId: '', inlineHide: [], promptCache: false, secondLook: false, bundledReview: false, effort: '', todoScan: false })
  Object.assign(cfg.reply, { maxComments: 5, maxFindingReplies: 5 })
  delete cfg.reply.mode
  cfg.judge.suggestedFixes = false
  cfg.anthropic.maxInputTokens = 250000
  vi.mocked(loadPrompt).mockResolvedValue({ content: 'System prompt here', source: 'repo' } as never)
  vi.mocked(fetchContext).mockResolvedValue([])
  logSpy.mockImplementation(() => {})
  warnSpy.mockImplementation(() => {})
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs() })

const text = (): string => scrub([
  ...out.comments.map((c, i) => `===== ${i + 1} ${c.kind} =====\n${c.body}`),
  `===== log =====\n${out.logs.join('\n')}`,
].join('\n\n') + '\n')

const holdsFindings = (c: Posted): boolean => c.kind === 'review' || c.kind.startsWith('root ') || /^thread \d+ comment 1$/.test(c.kind)

for (const vcs of ['bitbucket', 'azure'] as const) {
  describe(`classic blocks on ${vcs}`, () => {
    for (const [name, scenario] of Object.entries(CLASSIC)) {
      it(name, async () => {
        cfg.vcsProvider = vcs
        await scenario(vcs)
        for (const c of out.comments.filter(holdsFindings)) expect(BlockFormat.hasFindings(c.body), `${c.kind} holds a block`).toBe(true)
        await expect(text()).toMatchFileSnapshot(fileURLToPath(new URL(`${vcs}-${name}.txt`, DIR)))
      })
    }
  })
}

describe('thread roots', () => {
  it('first review with a fix, then a push and a re-raise', async () => {
    cfg.vcsProvider = 'bitbucket'
    await threadsReview()
    for (const c of out.comments.filter(c => c.kind.startsWith('root '))) expect(BlockFormat.hasFindings(c.body), `${c.kind} holds a block`).toBe(true)
    await expect(text()).toMatchFileSnapshot(fileURLToPath(new URL('threads-first-review-then-re-raise.txt', DIR)))
  })
})
