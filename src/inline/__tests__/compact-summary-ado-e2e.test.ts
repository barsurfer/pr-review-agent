import { describe, vi, beforeEach } from 'vitest'

const cfg = vi.hoisted(() => ({
  llmProvider: 'anthropic',
  vcsProvider: 'azure',
  llmApiKey: 'k',
  agentIdentity: 'review-bot',
  anthropic: { model: 'claude-sonnet-5-5', maxRetries: 1, maxInputTokens: 250000, maxTokens: 64000, extraPassMaxTokens: 0 },
  judge: { model: 'claude-haiku-5-5', maxRetries: 1, effort: '', policy: { keepMinor: true, keepUnverified: true }, fileContext: false, suggestedFixes: false },
  breadth: { enabled: false, model: '', effort: '', minFiles: 1, minUntouched: 0, benchmarkDeadlineSeconds: 840, judgeReserveSeconds: 270, passDeadline: false },
  lenses: { enabled: false, list: 'rel', model: '', recommend: false, sections: '', everyReview: true },
  reply: { maxComments: 5, maxFindingReplies: 5, model: 'claude-haiku-5-5', skipDirectedElsewhere: false } as Record<string, unknown>,
  review: {
    inlineReviews: true, inlineLowThreads: false, inlineAgentAccountId: '', inlineHide: [] as string[], inlineView: 'compact',
    maxFindings: 0, splitCheck: false, todoScan: false, effort: '', enableNitpicks: false, secondLook: false, lineNumbers: false, promptCache: false,
    targetMergeCheck: false, bundledReview: false, maxBundles: 8, cachedPassEffort: '', compactSummary: false,
  } as Record<string, unknown>,
  context: { maxFiles: 20, maxFileLines: 500 },
  skipSourceBranches: [] as string[], skipTargetBranches: [] as string[], onlyTargetBranches: [] as string[],
  trigger: { event: '', commentAuthor: '', ignoreCommentAuthors: [] as string[] },
  diffExcludePatterns: [] as string[],
  thresholds: { minChangedFiles: 0, maxChangedFiles: 200, minChangedLines: 0, maxChangedLines: 3000 },
  bitbucket: { workspace: '', baseUrl: '', username: '', token: '' },
  azure: { baseUrl: 'https://dev.azure.com', org: 'org', project: 'proj', pat: 'pat', accessToken: '' },
  usageRecordFile: '',
}))
vi.mock('../../config.js', () => ({ config: cfg, modelContextWindow: () => 1_000_000 }))
vi.mock('../../prompt/loader.js', () => ({ loadPrompt: vi.fn() }))
vi.mock('../../context/fetcher.js', () => ({ fetchContext: vi.fn() }))
vi.mock('../../review/usage.js', async importOriginal => ({ ...(await importOriginal() as object), logUsageRecord: vi.fn() }))
const completeStructured = vi.fn()
const complete = vi.fn()
vi.mock('../../llm/provider.js', () => ({ createProvider: vi.fn(() => ({ complete, completeStructured })) }))
const { clientMock } = vi.hoisted(() => ({ clientMock: { get: vi.fn(), post: vi.fn(), patch: vi.fn() } }))
vi.mock('axios', () => ({ default: { create: vi.fn(() => clientMock), isAxiosError: (e: any) => Boolean(e && e.isAxiosError) } }))
vi.mock('../../vcs/http-retry.js', async importOriginal => {
  const m = await importOriginal<typeof import('../../vcs/http-retry.js')>()
  const createVcsClients = ((...a: Parameters<typeof m.createVcsClients>) => m.createVcsClients(a[0], a[1], { ...a[2], sleep: async () => {} })) as typeof m.createVcsClients
  return { ...m, createVcsClients }
})

import { review } from '../../review/index.js'
import { loadPrompt } from '../../prompt/loader.js'
import { fetchContext } from '../../context/fetcher.js'
import type { ReviewObject } from '../../review/formatter.js'
import { ContentFilterError } from '../../llm/shared.js'
import { AzureDevOpsAdapter } from '../../vcs/azure.js'
import { FakeAzure, sha, BOT_ID, type FakeThread } from '../../vcs/__tests__/azure-fake.js'
import { COMPACT_HEADER } from '../compact-rows.js'
import { verifyAny } from '../state.js'
import { summaryScenarios } from './compact-summary-scenarios.js'

const M0 = sha(1), F1 = sha(2)

const lines = (tag: string, edit?: [number, string]): string => Array.from({ length: 40 }, (_, i) => (edit && i === edit[0] ? edit[1] : `${tag} ${i}`)).join('\n') + '\n'
const BASE: Record<string, string> = { 'src/one.ts': lines('one'), 'src/two.ts': lines('two'), 'src/three.ts': lines('three') }

type F = ReviewObject['findings'][number]
const POOL: F = { severity: 'HIGH', title: 'Pool leaks connections', file: 'src/one.ts', lines: '5', body: 'Connections are never released.' }
const NULLS: F = { severity: 'MEDIUM', title: 'Missing null check on user', file: 'src/two.ts', lines: '10', body: 'The user can be null here.' }
const TIMEOUT: F = { severity: 'LOW', title: 'Timeout is a magic number', file: 'src/two.ts', lines: '20', body: '30000 is repeated in two places.' }

const plain = { input_tokens: 100, output_tokens: 50 }
const object = (findings: F[]): ReviewObject => ({ summary: 'A reviewer summary of the change.', findings, behavioral_diff: [], production_risk: [], unresolved_questions: [], delta_stats: { resolved: 0, still_open: 1, new_findings: findings.length } })

let found: F[] = []
let judged = ''
let decide = false

function respond(): void {
  completeStructured.mockImplementation(async (_system: string, user: unknown, schema: any) => {
    const props = schema?.properties ?? {}
    if (props.fixed_confirmations && !props.decisions && !props.summary) return { object: { fixed_confirmations: [] }, usage: plain }
    if (props.decisions?.items?.properties?.reason_category) {
      return {
        object: {
          decisions: [...String(user).matchAll(/\[(c\d+)\]/g)].map(m => ({ candidate_id: m[1], reason_category: 'validated', evidence: 'src/one.ts:5', note: 'ok', score: 8 })),
          summary: judged, behavioral_diff: [], production_risk: [], unresolved_questions: [], merge_confidence: 70,
          ...(props.fixed_confirmations ? { fixed_confirmations: [] } : {}),
        },
        usage: plain,
      }
    }
    if (props.through) {
      const through = (props.through.enum as string[]).at(-1)!
      return { object: { through, text: 'Understood.', decisions: decide ? [{ id: 'F3', action: 'ignore', comment_id: through, quote: 'F3 is by design.', matched_by: 'id' }] : [] }, usage: plain }
    }
    if (props.summary) return { object: { ...object(found), ...(props.prior_status ? { prior_status: [] } : {}) }, usage: plain }
    if ('findings' in props) return { object: { findings: [] }, usage: plain }
    throw new Error('unexpected model call')
  })
}

vi.spyOn(console, 'log').mockImplementation(() => {})
vi.spyOn(console, 'warn').mockImplementation(() => {})

let fake: FakeAzure
let adapter: AzureDevOpsAdapter
let last: Record<string, any> | undefined
let counter = 10
let head = F1
let files = BASE

const run = async (): Promise<void> => { last = (await review(adapter, '7', false, undefined, 'off', false, 'repo')) as unknown as Record<string, any> }
const summaryThread = (): FakeThread => fake.threads.find(t => !t.comments[0]?.isDeleted && t.comments[0]?.content.startsWith(COMPACT_HEADER))!
// A commit with no file change leaves the delta empty, so the review has nothing to call a model about.
const advance = (change: boolean): void => {
  counter++
  const next = sha(counter)
  if (change) files = { ...files, 'src/three.ts': lines('three', [counter % 30, `edit ${counter}`]) }
  fake.add(next, [head], files)
  head = next
  fake.pr.lastMergeSourceCommit = next
}
const reviewerCalls = (): number => completeStructured.mock.calls.filter(c => c[2]?.properties?.findings && c[2]?.properties?.summary && !c[2]?.properties?.decisions).length

beforeEach(() => {
  vi.clearAllMocks()
  completeStructured.mockReset()
  complete.mockReset()
  respond()
  found = []
  judged = 'A judged summary that is long enough to pass.'
  decide = false
  last = undefined
  delete cfg.reply.mode
  Object.assign(cfg.review, { inlineReviews: true, inlineAgentAccountId: '', inlineView: 'compact', targetMergeCheck: false, compactSummary: false })
  vi.mocked(loadPrompt).mockResolvedValue({ content: 'System prompt here', source: 'repo' } as never)
  vi.mocked(fetchContext).mockResolvedValue([])
  fake = new FakeAzure({ lastMergeSourceCommit: F1, lastMergeTargetCommit: M0 })
  fake.add(M0, [], {})
  fake.add(F1, [M0], BASE)
  clientMock.get.mockImplementation(fake.get)
  clientMock.post.mockImplementation(fake.post)
  clientMock.patch.mockImplementation(fake.patch)
  adapter = new AzureDevOpsAdapter('https://dev.azure.com', 'org', 'proj', 'pat', '', false, undefined, '')
  adapter.setRepoSlug('repo')
  counter = 10
  head = F1
  files = BASE
})

describe('Azure DevOps', () => {
  summaryScenarios({
    setJudged: t => { judged = t },
    setFlag: on => { cfg.review.compactSummary = on },
    first: async clean => { found = clean ? [] : [POOL, NULLS, TIMEOUT]; await run(); completeStructured.mockClear() },
    rereview: async () => { advance(true); await run() },
    quietPush: async () => { advance(false); await run() },
    refresh: async () => {
      decide = true
      fake.addComment(summaryThread().id, `@<${fake.bot.id}> F3 is by design.`)
      await run()
    },
    refused: async () => { advance(true); completeStructured.mockRejectedValueOnce(new ContentFilterError({ signal: 'native_refusal', nativeFinishReason: 'refusal' })); await run() },
    body: () => summaryThread().comments[0].content,
    record: () => last!,
    reviewerCalls,
    signed: b => verifyAny(b, BOT_ID)?.version === 2,
  })
})
