import { describe, expect, vi, beforeEach } from 'vitest'

const cfg = vi.hoisted(() => ({
  llmProvider: 'anthropic',
  vcsProvider: 'bitbucket',
  llmApiKey: 'k',
  agentIdentity: 'review-bot',
  anthropic: { model: 'claude-sonnet-5-5', maxRetries: 1, maxInputTokens: 250000, maxTokens: 64000, extraPassMaxTokens: 0 },
  judge: { model: 'claude-haiku-5-5', maxRetries: 1, effort: '', policy: { keepMinor: true, keepUnverified: true }, fileContext: false, suggestedFixes: false },
  breadth: { enabled: false, model: '', effort: '', minFiles: 1, minUntouched: 0, benchmarkDeadlineSeconds: 840, judgeReserveSeconds: 270, passDeadline: false },
  lenses: { enabled: false, list: 'rel', model: '', recommend: false, sections: '', everyReview: true },
  reply: { maxComments: 5, maxFindingReplies: 5, model: 'claude-haiku-5-5', skipDirectedElsewhere: false },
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
  bitbucket: { workspace: 'test', baseUrl: '', username: 'bot', token: 'x' },
  azure: { org: '' },
  usageRecordFile: '',
}))
vi.mock('../../config.js', () => ({ config: cfg, modelContextWindow: () => 1_000_000 }))
vi.mock('../../prompt/loader.js', () => ({ loadPrompt: vi.fn() }))
vi.mock('../../context/fetcher.js', () => ({ fetchContext: vi.fn() }))
vi.mock('../../review/usage.js', async importOriginal => ({ ...(await importOriginal() as object), logUsageRecord: vi.fn() }))
const completeStructured = vi.fn()
vi.mock('../../llm/provider.js', () => ({ createProvider: vi.fn(() => ({ complete: vi.fn(), completeStructured })) }))

import { review } from '../../review/index.js'
import { loadPrompt } from '../../prompt/loader.js'
import { fetchContext } from '../../context/fetcher.js'
import type { ReviewObject } from '../../review/formatter.js'
import { ContentFilterError } from '../../llm/shared.js'
import { COMPACT_HEADER } from '../compact-rows.js'
import { verifyAny } from '../state.js'
import { makeFake, ME, type Fake } from './fake-bitbucket.js'
import { summaryScenarios } from './compact-summary-scenarios.js'

const bulk = (path: string, n: number): string => [
  `diff --git a/${path} b/${path}`, 'new file mode 100644', 'index 0000000..1111111', '--- /dev/null', `+++ b/${path}`, `@@ -0,0 +1,${n} @@`,
  ...Array.from({ length: n }, (_, i) => `+export const ${path.replace(/\W/g, '_')}_${i} = ${i}`), '',
].join('\n')
const PATHS = ['src/one.ts', 'src/two.ts', 'src/three.ts']
const DIFF = PATHS.map(p => bulk(p, 120)).join('')
const FILES = PATHS.map(path => ({ path, status: 'added' }))
const delta = (path: string, line: number, added: string): string => ['diff --git a/' + path + ' b/' + path, 'index 1111111..2222222 100644', '--- a/' + path, '+++ b/' + path, `@@ -${line},1 +${line},1 @@`, '-old', `+${added}`, ''].join('\n')

type F = ReviewObject['findings'][number]
const POOL: F = { severity: 'HIGH', title: 'Pool leaks connections', file: 'src/one.ts', lines: '5', body: 'Connections are never released.' }
const NULLS: F = { severity: 'MEDIUM', title: 'Missing null check on user', file: 'src/two.ts', lines: '10', body: 'The user can be null here.' }
const TIMEOUT: F = { severity: 'LOW', title: 'Timeout is a magic number', file: 'src/two.ts', lines: '20', body: '30000 is repeated in two places.' }

const plain = { input_tokens: 100, output_tokens: 50 }
const object = (findings: F[]): ReviewObject => ({ summary: 'A reviewer summary of the change.', findings, behavioral_diff: [], production_risk: [], unresolved_questions: [], delta_stats: { resolved: 0, still_open: 1, new_findings: findings.length } })

let found: F[] = []
let judged = ''
let reply: (schema: any) => object = () => ({})

const respond = async (_system: string, user: unknown, schema: any) => {
  const p = schema?.properties ?? {}
  if (p.fixed_confirmations && !p.decisions && !p.summary) return { object: { fixed_confirmations: [] }, usage: plain }
  if (p.decisions?.items?.properties?.reason_category) {
    return {
      object: {
        decisions: [...String(user).matchAll(/\[(c\d+)\]/g)].map(m => ({ candidate_id: m[1], reason_category: 'validated', evidence: 'src/one.ts:5', note: 'ok', score: 8 })),
        summary: judged, behavioral_diff: [], production_risk: [], unresolved_questions: [], merge_confidence: 70,
        ...(p.fixed_confirmations ? { fixed_confirmations: [] } : {}),
      },
      usage: plain,
    }
  }
  if (p.through) return { object: reply(schema), usage: plain }
  if (p.summary) return { object: { ...object(found), ...(p.prior_status ? { prior_status: [] } : {}) }, usage: plain }
  if ('findings' in p) return { object: { findings: [] }, usage: plain }
  throw new Error('unexpected model call')
}

vi.spyOn(console, 'log').mockImplementation(() => {})
vi.spyOn(console, 'warn').mockImplementation(() => {})

let fake: Fake
let last: Record<string, any> | undefined
let heads = 10
const run = async (): Promise<void> => { last = (await review(fake.adapter, '7', false, undefined, 'off')) as unknown as Record<string, any> }
const summary = () => fake.comments.find(c => !c.parentId && !c.inline && c.body.startsWith(COMPACT_HEADER))!
const push = (): void => { heads++; fake.hooks.head = heads.toString(16).repeat(12) + '0'.repeat(28) }
const reviewerCalls = (): number => completeStructured.mock.calls.filter(c => c[2]?.properties?.findings && c[2]?.properties?.summary && !c[2]?.properties?.decisions).length

beforeEach(() => {
  vi.clearAllMocks()
  completeStructured.mockReset()
  completeStructured.mockImplementation(respond)
  fake = makeFake()
  fake.hooks.diff = DIFF
  fake.hooks.files = FILES
  heads = 10
  push()
  Object.assign(cfg.review, { inlineReviews: true, inlineView: 'compact', bundledReview: false, compactSummary: false })
  vi.mocked(loadPrompt).mockResolvedValue({ content: 'System prompt here', source: 'repo' } as never)
  vi.mocked(fetchContext).mockResolvedValue([])
  found = []
  judged = 'A judged summary that is long enough to pass.'
  reply = () => ({})
})

describe('Bitbucket', () => {
  summaryScenarios({
    setJudged: t => { judged = t },
    setFlag: on => { cfg.review.compactSummary = on },
    first: async clean => { found = clean ? [] : [POOL, NULLS, TIMEOUT]; await run(); completeStructured.mockClear() },
    rereview: async () => { push(); fake.hooks.commitDiff = () => delta('src/three.ts', 15, 'x'); await run() },
    quietPush: async () => { push(); fake.hooks.commitDiff = () => ''; await run() },
    refresh: async () => {
      fake.add({ parentId: summary().id, body: '@review-bot F3 is by design.', authorIds: ['dev'] })
      reply = (schema: any) => {
        const through = (schema.properties.through.enum as string[]).at(-1)!
        return { through, text: 'Understood.', decisions: [{ id: 'F3', action: 'ignore', comment_id: through, quote: 'F3 is by design.', matched_by: 'id' }] } as never
      }
      await run()
    },
    refused: async () => { push(); fake.hooks.commitDiff = () => delta('src/three.ts', 15, 'x'); completeStructured.mockRejectedValueOnce(new ContentFilterError({ signal: 'native_refusal', nativeFinishReason: 'refusal' })); await run() },
    body: () => summary().body,
    record: () => last!,
    reviewerCalls,
    signed: b => verifyAny(b, ME)?.version === 2,
  })
})
