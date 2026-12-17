import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { VCSAdapter } from '../../vcs/adapter.js'

vi.mock('../../config.js', () => ({
  config: {
    vcsProvider: 'bitbucket', llmApiKey: 'k',
    anthropic: { model: 'claude-haiku-5-5', maxRetries: 1, maxInputTokens: 150_000, maxTokens: 32_000, modelContextTokens: 0 },
    judge: { model: 'claude-haiku-5-5', maxRetries: 1, effort: '', policy: { keepMinor: false, keepUnverified: false }, fileContext: false },
    breadth: { enabled: false, model: '', effort: '', minFiles: 5, minUntouched: 3, benchmarkDeadlineSeconds: 840 },
    lenses: { enabled: false, list: 'rel', model: '', recommend: false },
    agentIdentity: 'test-bot',
    reply: { maxComments: 3, model: '' },
    review: { maxFindings: 0, splitCheck: false, todoScan: false, effort: '', enableNitpicks: false, secondLook: false, lineNumbers: false, bundledReview: false, maxBundles: 8 },
    context: { maxFiles: 20, maxFileLines: 500 },
    skipSourceBranches: [], skipTargetBranches: [], onlyTargetBranches: [],
    trigger: { event: '', commentAuthor: '', ignoreCommentAuthors: [] },
    diffExcludePatterns: [],
    thresholds: { minChangedFiles: 0, maxChangedFiles: 0, minChangedLines: 0, maxChangedLines: 0 },
    bitbucket: { workspace: 'test' },
  },
  modelContextWindow: () => 200_000,
}))
vi.mock('../client.js', () => ({ runReview: vi.fn(), runCommentResponse: vi.fn(), runJudge: vi.fn(), runBreadth: vi.fn(), runLens: vi.fn() }))
vi.mock('../../prompt/loader.js', () => ({ loadPrompt: vi.fn() }))
vi.mock('../../context/fetcher.js', () => ({ fetchContext: vi.fn() }))
vi.mock('../usage.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../usage.js')>()), logUsageRecord: vi.fn() }))

import { review } from '../index.js'
import { runReview, runJudge, runCommentResponse } from '../client.js'
import { loadPrompt } from '../../prompt/loader.js'
import { fetchContext } from '../../context/fetcher.js'
import { config } from '../../config.js'
import { renderReview, buildReviewFooter, buildReplyFooter, type ReviewObject } from '../formatter.js'
import { ContentFilterError } from '../../llm/shared.js'

const HEAD = 'b'.repeat(40)
const HEAD12 = HEAD.slice(0, 12)
const OLD12 = 'a'.repeat(12)
const DIFF = 'diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1,2 @@\n+foo()\n+bar()\n'
const REVIEW: ReviewObject = {
  summary: 'risky', behavioral_diff: [], production_risk: [], unresolved_questions: [],
  findings: [{ severity: 'MEDIUM', title: 'Footer regex drifts', file: 'src/app.ts', lines: '1', body: 'The parser no longer matches.' }],
}
const footerFor = (head12: string): string => buildReviewFooter('test-bot', 'claude-haiku-5-5', 'repo', 1, head12, 'dev')
const REVIEW_URL = 'https://example.test/pr/9#comment-100'
const ANSWER_URL = 'https://example.test/pr/9#comment-200'

let posted: Array<{ id: string; body: string; createdOn: string }>
function adapter(urls: { comment?: string; reply?: string } = { comment: REVIEW_URL, reply: ANSWER_URL }): VCSAdapter {
  return {
    getPullRequestInfo: vi.fn().mockResolvedValue({ id: '9', title: 'T', description: '', author: 'dev', sourceBranch: 'feature/x', targetBranch: 'develop', sourceCommit: HEAD }),
    getDiff: vi.fn().mockResolvedValue(DIFF),
    getChangedFiles: vi.fn().mockResolvedValue([{ path: 'src/app.ts', status: 'modified' }]),
    getFileContent: vi.fn().mockResolvedValue(''),
    getRepoFileContent: vi.fn().mockResolvedValue(null),
    postComment: vi.fn(async (_id: string, body: string) => {
      posted.push({ id: String(posted.length + 1), body, createdOn: `2026-01-0${posted.length + 1}T00:00:00Z` })
      return urls.comment ? { url: urls.comment } : undefined
    }),
    getPreviousReviewComments: vi.fn(async () => posted.map(p => ({ ...p, resolved: false }))),
    getRepliesToReviewComments: vi.fn().mockResolvedValue({ replies: [], agentReplyCount: 0 }),
    postReply: vi.fn(async () => (urls.reply ? { url: urls.reply } : undefined)),
    getCommitDiff: vi.fn().mockResolvedValue(DIFF),
  } as unknown as VCSAdapter
}
const asked = (a: VCSAdapter): void => {
  vi.mocked(a.getRepliesToReviewComments).mockResolvedValue({ replies: [{ id: '7', parentId: '1', author: 'dev', body: 'why?', createdOn: '2026-01-03T00:00:00Z' }], agentReplyCount: 0 } as never)
}
const priorReview = (): void => { posted = [{ id: '1', body: `### Summary\nok\n${footerFor(HEAD12)}`, createdOn: '2026-01-01T00:00:00Z' }] }

beforeEach(() => {
  vi.clearAllMocks()
  posted = []
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.mocked(loadPrompt).mockResolvedValue({ content: 'System prompt here', source: 'repo' })
  vi.mocked(fetchContext).mockResolvedValue([])
  vi.mocked(runReview).mockResolvedValue({ text: renderReview(REVIEW), usage: { input_tokens: 1_000, output_tokens: 500, cost_usd: 0.003 }, review: REVIEW })
  vi.mocked(runJudge).mockImplementation(async (_k, _m, _r, _t, _e, _d, rev) => ({ text: `${renderReview(rev as ReviewObject)}\n\n### Merge Confidence: 80%\n\n*"x"*`, usage: { input_tokens: 500, output_tokens: 50, cost_usd: 0.001 }, scores: [{ title: 't', severity: 'MEDIUM' as const, score: 8 }] }))
  vi.mocked(runCommentResponse).mockResolvedValue({ text: 'Answer.', usage: { input_tokens: 500, output_tokens: 100 } })
})
afterEach(() => { vi.restoreAllMocks() })

describe('result_url in the classic flow', () => {
  it('a posted review records the review url', async () => {
    const record = await review(adapter(), '9', false, undefined, 'off', true)
    expect(record!.action).toBe('REVIEW')
    expect(record!.result_url).toBe(REVIEW_URL)
  })

  it('a posted answer records the answer url', async () => {
    priorReview()
    const a = adapter()
    asked(a)
    const record = await review(a, '9', false, undefined, 'off', true)
    expect(record!.action).toBe('REPLY')
    expect(record!.result_url).toBe(ANSWER_URL)
  })

  it('a posted decline reply records the answer url', async () => {
    priorReview()
    const a = adapter()
    asked(a)
    vi.mocked(runCommentResponse).mockRejectedValue(new ContentFilterError({ signal: 'native_refusal', nativeFinishReason: 'refusal', usage: { input_tokens: 300, output_tokens: 0, cost_usd: 0.0003 } }))
    const record = await review(a, '9', false, undefined, 'off', true)
    expect(record!.action).toBe('REPLY')
    expect(record!.result_url).toBe(ANSWER_URL)
  })

  it('a content-filter notice records its url on the SKIP', async () => {
    vi.mocked(runReview).mockRejectedValue(new ContentFilterError({ signal: 'native_refusal', nativeFinishReason: 'refusal', usage: { input_tokens: 4_000, output_tokens: 0, cost_usd: 0.004 } }))
    const record = await review(adapter(), '9', false, undefined, 'off', true)
    expect(record!.action).toBe('SKIP')
    expect(record!.result_url).toBe(REVIEW_URL)
  })

  it('is absent when the adapter returns no url', async () => {
    const record = await review(adapter({}), '9', false, undefined, 'off', true)
    expect(record!.action).toBe('REVIEW')
    expect(record).not.toHaveProperty('result_url')
  })

  it('is absent on a dry run', async () => {
    const record = await review(adapter(), '9', true, undefined, 'off', true)
    expect(record).not.toHaveProperty('result_url')
  })

  it('is absent on the reply-limit note', async () => {
    const cfg = config as any
    cfg.reply.limitPerReview = true
    try {
      posted = [{ id: '1', body: `### Summary\nold\n${footerFor(OLD12)}`, createdOn: '2026-01-01T00:00:00Z' }, { id: '2', body: `### Summary\nok\n${footerFor(HEAD12)}`, createdOn: '2026-01-05T00:00:00Z' }]
      const agent = (id: string, at: string) => ({ id, parentId: '2', author: 'Agent', body: 'Confirmed.' + buildReplyFooter('test-bot', 'claude-haiku-5-5'), createdOn: at })
      const question = { id: 'q', parentId: '2', author: 'dev', body: 'Why?', createdOn: '2026-01-09T00:00:00Z' }
      const all = [agent('a1', '2026-01-06T00:00:00Z'), agent('a2', '2026-01-07T00:00:00Z'), agent('a3', '2026-01-08T00:00:00Z'), question]
      const a = adapter()
      vi.mocked(a.getRepliesToReviewComments).mockImplementation((async (_p: string, _i: string[], includeAnswered?: boolean) => ({ replies: includeAnswered ? all : [question], agentReplyCount: 3 })) as never)
      const record = await review(a, '9', false, undefined, 'off', true)
      expect(a.postReply).toHaveBeenCalledTimes(1)
      expect(record!.reply_limit_note).toBe(true)
      expect(record).not.toHaveProperty('result_url')
    } finally {
      cfg.reply.limitPerReview = false
    }
  })

  it('is absent on NO_CHANGE', async () => {
    posted = [{ id: '1', body: `### Summary\nold\n${footerFor(OLD12)}`, createdOn: '2026-01-01T00:00:00Z' }]
    const none = { ...REVIEW, findings: [], summary: '', no_change: true }
    vi.mocked(runReview).mockResolvedValue({ text: renderReview(none), usage: { input_tokens: 1_000, output_tokens: 500, cost_usd: 0.003 }, review: none })
    const a = adapter()
    const record = await review(a, '9', false, undefined, 'off', true)
    expect(record!.action).toBe('NO_CHANGE')
    expect(a.postComment).not.toHaveBeenCalled()
    expect(record).not.toHaveProperty('result_url')
  })

  it('is absent on a branch SKIP and a size SKIP', async () => {
    const cfg = config as any
    cfg.skipTargetBranches = ['develop']
    try {
      const record = await review(adapter(), '9', false, undefined, 'off', true)
      expect(record!.action).toBe('SKIP')
      expect(record).not.toHaveProperty('result_url')
    } finally {
      cfg.skipTargetBranches = []
    }
    cfg.thresholds.minChangedFiles = 5
    try {
      const record = await review(adapter(), '9', false, undefined, 'off', true)
      expect(record!.action).toBe('SKIP')
      expect(record).not.toHaveProperty('result_url')
    } finally {
      cfg.thresholds.minChangedFiles = 0
    }
  })

  it('is absent when the head was already reviewed', async () => {
    priorReview()
    const record = await review(adapter(), '9', false, undefined, 'off', true)
    expect(record!.action).toBe('DEDUP_SKIP')
    expect(record).not.toHaveProperty('result_url')
  })

  it('is absent when another run posted the head first', async () => {
    const a = adapter()
    vi.mocked(a.getPreviousReviewComments).mockResolvedValueOnce([]).mockResolvedValue([{ id: '1', body: `### Summary\nok\n${footerFor(HEAD12)}`, createdOn: '2026-01-01T00:00:00Z' }] as never)
    const record = await review(a, '9', false, undefined, 'off', true)
    expect(record!.action).toBe('DEDUP_SKIP')
    expect(a.postComment).not.toHaveBeenCalled()
    expect(record).not.toHaveProperty('result_url')
  })

  it('a re-review on a new head records the review url', async () => {
    posted = [{ id: '1', body: `### Summary\nold\n${footerFor(OLD12)}`, createdOn: '2026-01-01T00:00:00Z' }]
    const record = await review(adapter(), '9', false, undefined, 'off', true)
    expect(record!.action).toBe('RE_REVIEW')
    expect(record!.result_url).toBe(REVIEW_URL)
  })
})
