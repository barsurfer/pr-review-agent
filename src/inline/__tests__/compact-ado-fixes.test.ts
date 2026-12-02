import { describe, it, expect, vi, beforeEach } from 'vitest'

const cfg = vi.hoisted(() => ({
  llmProvider: 'anthropic',
  vcsProvider: 'azure',
  llmApiKey: 'k',
  agentIdentity: 'review-bot',
  anthropic: { model: 'claude-sonnet-5-5', maxRetries: 1, maxInputTokens: 250000, maxTokens: 64000, extraPassMaxTokens: 0 },
  judge: { model: 'claude-haiku-5-5', maxRetries: 1, effort: '', policy: { keepMinor: true, keepUnverified: true }, fileContext: false, suggestedFixes: true },
  breadth: { enabled: false, model: '', effort: '', minFiles: 1, minUntouched: 0, benchmarkDeadlineSeconds: 840, judgeReserveSeconds: 270, passDeadline: false },
  lenses: { enabled: false, list: 'rel', model: '', recommend: false, sections: '', everyReview: true },
  reply: { maxComments: 5, maxFindingReplies: 5, model: 'claude-haiku-5-5', skipDirectedElsewhere: false } as Record<string, unknown>,
  review: {
    inlineReviews: true, inlineLowThreads: false, inlineAgentAccountId: '', inlineHide: [] as string[], inlineView: 'compact',
    maxFindings: 0, splitCheck: false, todoScan: false, effort: '', enableNitpicks: false, secondLook: false, lineNumbers: false, promptCache: false,
    targetMergeCheck: false, bundledReview: false, maxBundles: 8, cachedPassEffort: '',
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

import { review } from '../../review/index.js'
import { loadPrompt } from '../../prompt/loader.js'
import { fetchContext } from '../../context/fetcher.js'
import type { ReviewObject } from '../../review/formatter.js'
import { SUGGESTED_FIX_MARKER, stripSuggestedFixes } from '../../review/suggested-fix.js'
import { AzureDevOpsAdapter } from '../../vcs/azure.js'
import { FakeAzure, sha, BOT_ID, type FakeThread } from '../../vcs/__tests__/azure-fake.js'
import { COMPACT_HEADER, parseCompactBody } from '../compact-rows.js'
import { verifyAny } from '../state.js'

vi.mock('../../vcs/http-retry.js', async importOriginal => {
  const m = await importOriginal<typeof import('../../vcs/http-retry.js')>()
  const createVcsClients = ((...a: Parameters<typeof m.createVcsClients>) => m.createVcsClients(a[0], a[1], { ...a[2], sleep: async () => {} })) as typeof m.createVcsClients
  return { ...m, createVcsClients }
})

const M0 = sha(1), F1 = sha(2), F2 = sha(3), F3 = sha(4)
const HEAD12 = F1.slice(0, 12)

const lines = (tag: string, edit?: [number, string]): string => Array.from({ length: 40 }, (_, i) => (edit && i === edit[0] ? edit[1] : `${tag} ${i}`)).join('\n') + '\n'
const BASE: Record<string, string> = { 'src/one.ts': lines('one'), 'src/two.ts': lines('two'), 'src/three.ts': lines('three') }
const THREE_EDIT: Record<string, string> = { ...BASE, 'src/three.ts': lines('three', [14, 'x']) }
const ONE_EDIT: Record<string, string> = { ...THREE_EDIT, 'src/one.ts': lines('one', [5, 'const pool = createPool({ max: 5 })']) }

type F = ReviewObject['findings'][number]
const POOL: F = { severity: 'HIGH', title: 'Pool leaks connections', file: 'src/one.ts', lines: '5', body: 'Connections are never released.' }
const NULLS: F = { severity: 'MEDIUM', title: 'Missing null check on user', file: 'src/two.ts', lines: '10', body: 'The user can be null here.' }
const TIMEOUT: F = { severity: 'LOW', title: 'Timeout is a magic number', file: 'src/two.ts', lines: '20', body: '30000 is repeated in two places.' }

interface Prop { proposal?: string; free?: string; text?: string }
const POOL_FIX: Prop = { proposal: 'pool.release()', free: 'Connections are never released, so the pool drains.', text: 'Connections are never released, so the pool drains. Release them.' }
const NULLS_FIX: Prop = { proposal: 'return <div>{user}</div>', free: 'The user can be null here and <b>crashes</b> the render.', text: 'The user can be null here and <b>crashes</b> the render. Guard it.' }

const plain = { input_tokens: 100, output_tokens: 50 }
const object = (findings: F[]): ReviewObject => ({ summary: 'A change.', findings, behavioral_diff: [], production_risk: [], unresolved_questions: [], delta_stats: { resolved: 0, still_open: 1, new_findings: findings.length } })

let found: F[] = []
let props: Prop[] = []

function respond(): void {
  completeStructured.mockImplementation(async (_system: string, user: unknown, schema: any) => {
    const p = schema?.properties ?? {}
    if (p.decisions?.items?.properties?.reason_category) {
      return {
        object: {
          decisions: [...String(user).matchAll(/\[(c\d+)\]/g)].map(m => {
            const x = props[Number(m[1].slice(1))] ?? {}
            return {
              candidate_id: m[1], reason_category: 'validated', evidence: 'src/one.ts:5', note: 'ok', score: 8,
              ...(x.proposal ? { proposal: x.proposal } : {}), ...(x.free ? { body_without_fix: x.free } : {}), ...(x.text ? { rewritten_body: x.text } : {}),
            }
          }),
          summary: 'A judged summary long enough.', behavioral_diff: [], production_risk: [], unresolved_questions: [], merge_confidence: 70,
        },
        usage: plain,
      }
    }
    if (p.summary) return { object: { ...object(found), ...(p.prior_status ? { prior_status: [] } : {}) }, usage: plain }
    if ('findings' in p) return { object: { findings: [] }, usage: plain }
    throw new Error('unexpected model call')
  })
  complete.mockResolvedValue({ text: 'A classic reply.', usage: plain })
}

vi.spyOn(console, 'log').mockImplementation(() => {})
vi.spyOn(console, 'warn').mockImplementation(() => {})

let fake: FakeAzure
let adapter: AzureDevOpsAdapter
let last: Record<string, any> | undefined

// F2 touches only three.ts, F3 then touches one.ts.
function world(): void {
  fake = new FakeAzure({ lastMergeSourceCommit: F1, lastMergeTargetCommit: M0 })
  fake.add(M0, [], {})
  fake.add(F1, [M0], BASE)
  fake.add(F2, [F1], THREE_EDIT)
  fake.add(F3, [F2], ONE_EDIT)
  clientMock.get.mockImplementation(fake.get)
  clientMock.post.mockImplementation(fake.post)
  clientMock.patch.mockImplementation(fake.patch)
  adapter = new AzureDevOpsAdapter('https://dev.azure.com', 'org', 'proj', 'pat', '', false, undefined, '')
  adapter.setRepoSlug('repo')
}

const run = async () => { last = (await review(adapter, '7', false, undefined, 'off', false, 'repo')) as unknown as Record<string, any>; return last }
const record = (): Record<string, any> => last!
const push = (head: string): void => { fake.pr.lastMergeSourceCommit = head }
const summaryThread = (): FakeThread => fake.threads.find(t => !t.comments[0]?.isDeleted && t.comments[0]?.content.startsWith(COMPACT_HEADER))!
const body = (): string => summaryThread().comments[0].content
const rows = () => parseCompactBody(body()).findings
const rowOf = (id: string) => rows().find(f => f.id === id)!
const blockCount = (b = body()): number => (b.match(new RegExp(SUGGESTED_FIX_MARKER, 'g')) ?? []).length
const judgeCalls = () => completeStructured.mock.calls.filter(c => c[2]?.properties?.decisions?.items?.properties?.reason_category)
const firstReview = async (): Promise<void> => { found = [POOL, NULLS, TIMEOUT]; props = [POOL_FIX, NULLS_FIX]; await run(); completeStructured.mockClear() }

beforeEach(() => {
  vi.clearAllMocks()
  completeStructured.mockReset()
  complete.mockReset()
  respond()
  found = []
  props = []
  last = undefined
  Object.assign(cfg.judge, { suggestedFixes: true })
  Object.assign(cfg.review, { inlineReviews: true, inlineAgentAccountId: '', inlineView: 'compact', targetMergeCheck: false })
  vi.mocked(loadPrompt).mockResolvedValue({ content: 'System prompt here', source: 'repo' } as never)
  vi.mocked(fetchContext).mockResolvedValue([])
  world()
})

describe('suggested fixes on Azure DevOps', () => {
  it('draws the blocks under open blocks in the details footer layout, signed with the hidden state line', async () => {
    await firstReview()
    expect(blockCount()).toBe(2)
    expect(body()).toContain(`  ${POOL_FIX.free}\n\n**Suggested fix:**\n\n\`\`\`${SUGGESTED_FIX_MARKER}\npool.release()\n\`\`\`\n\n#### F2 · MEDIUM`)
    expect(verifyAny(body(), BOT_ID)?.state).toEqual({ n: 1, commits: [HEAD12] })
    expect(body().trimEnd().split('\n').pop()).toMatch(/^\[\/\/\]: # \(inline-state v2 n=1 c=[0-9a-f]{12} o=[0-9a-f]{12}:F1.F2.F3 i=3 chk=[0-9a-f]{16}\)$/)
    expect(body()).toMatch(/<details><summary>Review history<\/summary>/)
    expect(stripSuggestedFixes(body())).not.toContain(SUGGESTED_FIX_MARKER)
    expect(record().inline.compact.fixes).toEqual({ rendered: 2, fresh: 2, carried: 0, rejected: 0, trimmed: 0 })
    expect(judgeCalls()).toHaveLength(0)
  })

  it('leaves the fix code raw while the explanation is defanged, and reads the code back exactly', async () => {
    await firstReview()
    expect(body()).toContain('return <div>{user}</div>')
    expect(body()).toContain('<​b>crashes<​/b>')
    expect(rowOf('F2').fix?.code).toBe('return <div>{user}</div>')
    expect(rowOf('F2').body).toBe('The user can be null here and <b>crashes</b> the render.')
  })

  it('carries a fix while its file stays out of the delta and drops it when a later delta touches the file', async () => {
    await firstReview()
    push(F2)
    found = []
    await run()
    expect(blockCount()).toBe(2)
    expect(record().inline.compact.fixes).toEqual({ rendered: 2, fresh: 0, carried: 2, rejected: 0, trimmed: 0 })
    expect(rowOf('F1').body).toBe(POOL_FIX.free)

    push(F3)
    await run()
    expect(rowOf('F1').fix).toBeUndefined()
    expect(rowOf('F2').fix?.code).toBe('return <div>{user}</div>')
    expect(blockCount()).toBe(1)
    expect(record().inline.compact.fixes).toMatchObject({ rendered: 1, carried: 1 })
    expect(verifyAny(body(), BOT_ID)?.state.n).toBe(3)
  })

  it('with the flag off the summary has no block and matches a run whose judge gave no proposals', async () => {
    cfg.judge.suggestedFixes = false
    found = [POOL, NULLS]
    props = [{ free: POOL_FIX.free }, { free: NULLS_FIX.free }]
    await run()
    const withFields = body()
    world()
    props = []
    await run()
    expect(body()).toBe(withFields)
    expect(blockCount()).toBe(0)
    expect(record().inline.compact.fixes).toBeUndefined()
  })

  it('the judge request carries the compact add-on', async () => {
    found = [POOL]
    props = [POOL_FIX]
    await run()
    const [call] = judgeCalls()
    expect(call[0]).toContain('## COMPACT FINDING TEXT')
    expect(call[2].properties.decisions.items.properties.body_without_fix.description).toContain('2-4 sentences')
  })
})
