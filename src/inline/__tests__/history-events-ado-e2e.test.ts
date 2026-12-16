import { describe, it, expect, vi, beforeEach } from 'vitest'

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
    targetMergeCheck: false, bundledReview: false, maxBundles: 8, cachedPassEffort: '', compactSummary: false, compactHistory: 'events',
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
import { FakeAzure, sha, httpError, BOT_ID, HUMAN_ID, type FakeThread } from '../../vcs/__tests__/azure-fake.js'
import { COMPACT_HEADER } from '../compact-rows.js'
import { verifyAny } from '../state.js'
import { parseEventText } from '../../vcs/review-event.js'
import { parseCompletedLine } from '../compact-rows.js'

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
  Object.assign(cfg.review, { inlineReviews: true, inlineAgentAccountId: '', inlineView: 'compact', targetMergeCheck: false, compactSummary: false, compactHistory: 'events' })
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

const S = (v: string) => ({ $type: 'System.String', $value: v })
const typed = (): FakeThread[] => fake.threads.filter(t => (t.properties as any)?.AiReviewSummary !== undefined)
const writes = (): number => fake.writes.length
const HEAD_URL = 'https://dev.azure.com/org/proj/_git/repo/pullrequest/7?discussionId='
const hev = (): Record<string, any> => last!.inline.compact.history_event
const hasHistoryLine = (b: string): boolean => /^- Review [0-9]+ · /m.test(b)

describe('events mode on Azure DevOps', () => {
  it('E1: a first review posts one typed system thread with key properties and a details link', async () => {
    found = [POOL, NULLS, TIMEOUT]
    await run()
    expect(typed()).toHaveLength(1)
    const t = typed()[0]
    const sum = summaryThread()
    expect(t.status).toBeUndefined()
    expect(t.comments[0]).toMatchObject({ commentType: 'system', parentCommentId: 0, author: { id: BOT_ID } })
    expect(t.comments[0].content).toMatch(new RegExp(`^AI review 1 · [0-9a-f]{7} · 3 new · 3 open · details: ${HEAD_URL.replace(/[.?]/g, '\\$&')}${sum.id}$`))
    expect(t.properties).toEqual({
      CodeReviewThreadType: S('AutoCompleteUpdate'), AiReviewSummary: S(String(sum.id)), AiReviewNumber: S('1'), AiReviewCommit: S(head.slice(0, 7)),
    })
    expect(hasHistoryLine(sum.comments[0].content)).toBe(false)
    expect(sum.comments[0].content).not.toContain('<details>')
    expect(hev()).toEqual({ mode: 'events', status: 'posted', target: 'timeline', n: 1, id: String(t.id) })
    expect(last!.inline.compact.summary_url).toBe(`${HEAD_URL}${sum.id}`)
  })

  it('E2: a re-review adds a second thread, and a dedup run adds none', async () => {
    found = [POOL, NULLS, TIMEOUT]
    await run()
    advance(true)
    await run()
    expect(typed().map(t => parseEventText(t.comments[0].content)!.n)).toEqual([1, 2])
    const before = typed().length
    await run()
    expect(typed()).toHaveLength(before)
    expect(last!.inline.compact.history_event).toBeUndefined()
  })

  it('E5e: a 4xx on the event thread is refused and the review stands', async () => {
    await run()
    advance(true)
    fake.failWrite = (_n, method, url) => (method === 'POST' && /threads$/.test(url) ? Object.assign(new Error('HTTP 403'), { isAxiosError: true, response: { status: 403 } }) : undefined)
    await run()
    expect(hev()).toMatchObject({ status: 'failed', reason: 'refused' })
    expect(last!.action).toBe('RE_REVIEW')
  })

  it('E9: a dry run posts nothing', async () => {
    await run()
    advance(true)
    const before = writes()
    last = (await review(adapter, '7', true, undefined, 'off', false, 'repo')) as unknown as Record<string, any>
    expect(writes()).toBe(before)
    expect(hev()).toMatchObject({ status: 'dry_run', n: 2 })
  })

  it('E11: typed threads never reach the listing, a flag-off style read or the reply logic', async () => {
    found = [POOL]
    await run()
    fake.addThread('Jane voted', { author: { id: BOT_ID, displayName: 'Review Bot' }, type: 'system', properties: { CodeReviewThreadType: S('VoteUpdate') } })
    const before = typed().length
    await run()
    expect(typed()).toHaveLength(before)
    expect(last!.inline.outcome).toBe('dedup')
  })

  it('E12 (summary_url): footer mode records the url and writes no event', async () => {
    cfg.review.compactHistory = 'footer'
    await run()
    expect(typed()).toHaveLength(0)
    expect(hasHistoryLine(summaryThread().comments[0].content)).toBe(true)
    expect(last!.inline.compact.summary_url).toBe(`${HEAD_URL}${summaryThread().id}`)
  })
})

describe('events mode on Azure DevOps: more scenarios', () => {
  const BOT = { id: BOT_ID, displayName: 'Review Bot' }
  const refuse = (): void => { completeStructured.mockRejectedValueOnce(new ContentFilterError({ signal: 'native_refusal', nativeFinishReason: 'refusal' })) }
  const keys = (summary: string, n: number, c7: string) => ({ CodeReviewThreadType: S('AutoCompleteUpdate'), AiReviewSummary: S(summary), AiReviewNumber: S(String(n)), AiReviewCommit: S(c7) })
  const seedNext = (o: { author?: typeof BOT; summary?: string } = {}): FakeThread => {
    advance(true)
    return fake.addThread(`AI review 2 · ${head.slice(0, 7)} · 3 new · 3 open`, { author: o.author ?? BOT, type: 'system', properties: keys(o.summary ?? String(summaryThread().id), 2, head.slice(0, 7)) })
  }
  const n = (t: FakeThread): number => parseEventText(t.comments[0].content)!.n

  beforeEach(() => { found = [POOL, NULLS, TIMEOUT] })

  it('E4: a no-change refresh and a notice each post one label event', async () => {
    await run()
    advance(false)
    await run()
    expect(typed().map(t => t.comments[0].content)[1]).toMatch(/ · no reviewable changes · not re-reviewed( · details: .*)?$/)
    advance(true)
    refuse()
    await run()
    expect(typed()).toHaveLength(3)
    expect(typed()[2].comments[0].content).toMatch(/ · review not completed \(content filter\)/)
  })

  it('E5a: an event seeded by the bot for this summary, number and commit is found, not reposted', async () => {
    await run()
    const seeded = seedNext()
    await run()
    expect(typed()).toHaveLength(2)
    expect(hev()).toMatchObject({ status: 'exists', id: String(seeded.id) })
  })

  it('E5b: the same event seeded by a human is ignored', async () => {
    await run()
    seedNext({ author: { id: HUMAN_ID, displayName: 'Jane Doe' } })
    await run()
    expect(typed()).toHaveLength(3)
    expect(hev().status).toBe('posted')
  })

  it('E5c: an event seeded for another summary thread does not match', async () => {
    await run()
    seedNext({ summary: '999' })
    await run()
    expect(typed()).toHaveLength(3)
    expect(hev().status).toBe('posted')
  })

  it('E5d: an uncertain event POST is never resent, and the next run on the head is a dedup', async () => {
    await run()
    advance(true)
    fake.failWrite = (_n, method, url) => (method === 'POST' && /threads$/.test(url) ? httpError() : undefined)
    await run()
    expect(hev()).toMatchObject({ status: 'uncertain', n: 2 })
    expect(last!.action).toBe('RE_REVIEW')
    fake.failWrite = undefined
    const before = writes()
    await run()
    expect(writes()).toBe(before)
    expect(last!.inline.outcome).toBe('dedup')
  })

  it('E5f: a failed lookup posts nothing', async () => {
    await run()
    advance(true)
    let armed = false
    fake.afterWrite = () => { armed = true }
    const get = fake.get
    clientMock.get.mockImplementation(async (url: string, cfg: any) => {
      if (armed && /\/threads$/.test(url)) throw httpError(403)
      return get(url, cfg)
    })
    await run()
    expect(hev()).toMatchObject({ status: 'failed', reason: 'lookup', n: 2 })
    expect(typed()).toHaveLength(1)
  })

  it('E5g: an uncertain summary edit posts no event, and the next run posts that number once', async () => {
    await run()
    advance(true)
    fake.failWrite = (_n, method) => (method === 'PATCH' ? httpError() : undefined)
    await run()
    expect(hev().status).toBe('not_written')
    expect(typed()).toHaveLength(1)
    fake.failWrite = undefined
    await run()
    expect(typed().map(n)).toEqual([1, 2])
  })

  it('E6a: a dedup run that answers a question posts no event', async () => {
    await run()
    const before = typed().length
    fake.addComment(summaryThread().id, `@<${fake.bot.id}> F3 is by design.`)
    await run()
    expect(typed()).toHaveLength(before)
    expect(last!.inline.compact.history_event).toBeUndefined()
  })

  it('E7: toggling footer to events drops the lines, and back to footer keeps only the new line', async () => {
    cfg.review.compactHistory = 'footer'
    await run()
    advance(true)
    await run()
    expect(hasHistoryLine(summaryThread().comments[0].content)).toBe(true)
    cfg.review.compactHistory = 'events'
    advance(true)
    await run()
    expect(hasHistoryLine(summaryThread().comments[0].content)).toBe(false)
    expect(typed().map(n)).toEqual([3])
    cfg.review.compactHistory = 'footer'
    advance(true)
    await run()
    expect(summaryThread().comments[0].content.match(/^- Review [0-9]+ · /gm)).toEqual(['- Review 4 · '])
    expect(typed()).toHaveLength(1)
  })

  it('E8: a recreated summary gets an event that names the new thread', async () => {
    await run()
    advance(true)
    const old = summaryThread()
    let done = false
    fake.failWrite = (_n, method) => {
      if (method !== 'PATCH' || done) return undefined
      done = true
      fake.deleteRoot(old)
      return httpError(404)
    }
    await run()
    const fresh = summaryThread()
    expect(fresh.id).not.toBe(old.id)
    const e = typed().find(t => (t.properties as any).AiReviewSummary.$value === String(fresh.id))!
    expect(e.comments[0].content).toContain(`${HEAD_URL}${fresh.id}`)
    expect(n(e)).toBe(2)
  })

  it('E10: a notice in events mode keeps the completed count and the next run continues from it', async () => {
    await run()
    advance(true)
    refuse()
    await run()
    expect(parseCompletedLine(summaryThread().comments[0].content)).toBe(1)
    advance(true)
    await run()
    expect(last!.review_number).toBe(2)
    expect(last!.action).toBe('RE_REVIEW')
  })
})
