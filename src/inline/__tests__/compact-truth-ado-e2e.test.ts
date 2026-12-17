import { describe, vi, beforeEach } from 'vitest'

const cfg = vi.hoisted(() => ({
  llmProvider: 'anthropic',
  vcsProvider: 'azure',
  llmApiKey: 'k',
  agentIdentity: 'review-bot',
  anthropic: { model: 'claude-sonnet-5-5', maxRetries: 1, maxInputTokens: 250000, maxTokens: 64000, extraPassMaxTokens: 0 },
  judge: { model: 'claude-haiku-5-5', maxRetries: 1, effort: '', policy: { keepMinor: true, keepUnverified: true }, fileContext: false, suggestedFixes: true },
  breadth: { enabled: false, model: '', effort: '', minFiles: 1, minUntouched: 0, benchmarkDeadlineSeconds: 840, judgeReserveSeconds: 270, passDeadline: false },
  lenses: { enabled: false, list: 'rel', model: '', recommend: false, sections: '', everyReview: true },
  reply: { maxComments: 5, maxFindingReplies: 5, model: 'claude-haiku-5-5', skipDirectedElsewhere: false, mode: 'on' } as Record<string, unknown>,
  review: {
    inlineReviews: true, inlineLowThreads: false, inlineAgentAccountId: '', inlineHide: [] as string[], inlineView: 'compact', compactSummary: true,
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
vi.mock('../../llm/provider.js', () => ({ createProvider: vi.fn(() => ({ complete: vi.fn(), completeStructured })) }))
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
import { AzureDevOpsAdapter } from '../../vcs/azure.js'
import { FakeAzure, sha, BOT_ID, HUMAN_ID, type FakeThread } from '../../vcs/__tests__/azure-fake.js'
import { COMPACT_HEADER } from '../compact-rows.js'
import { parseAnswerMarker } from '../markers.js'
import { verifyAny } from '../state.js'
import { ANSWER_1_TEXT, BOT_NO_DECISION, DEV_A, DEV_B, DEV_B_TEXT, HISTORY_PASTE, OWNER_Q_TEXT, WHY_3_TEXT, answerWithMarker, pr155Body, replayScenarios, type CommentKey, type ReplayDecision, type ReplayHarness } from './pr155-replay.js'

const M0 = sha(1)
const F1 = sha(2)
const HEAD12 = F1.slice(0, 12)
const DEV_A_AUTHOR = { id: HUMAN_ID, displayName: DEV_A }
const DEV_B_AUTHOR = { id: '3a1b77c2-1111-4111-8111-000000000002', displayName: DEV_B }
const lines = (tag: string): string => Array.from({ length: 40 }, (_, i) => `${tag} ${i}`).join('\n') + '\n'

const logSpy = vi.spyOn(console, 'log')
const warnSpy = vi.spyOn(console, 'warn')

let fake: FakeAzure
let adapter: AzureDevOpsAdapter
let last: Record<string, any> | undefined
let thread: FakeThread
let ids: Record<string, number> = {}
let seeded = 0
let replyText = ''
let replyDecisions: ReplayDecision[] = []

const mention = (text: string): string => `@<${fake.bot.id}> ${text}`

const harness: ReplayHarness = {
  seed(upTo) {
    fake = new FakeAzure({ lastMergeSourceCommit: F1, lastMergeTargetCommit: M0 })
    fake.add(M0, [], {})
    fake.add(F1, [M0], { 'src/one.ts': lines('one') })
    clientMock.get.mockImplementation(fake.get)
    clientMock.post.mockImplementation(fake.post)
    clientMock.patch.mockImplementation(fake.patch)
    adapter = new AzureDevOpsAdapter('https://dev.azure.com', 'org', 'proj', 'pat', '', false, undefined, '')
    adapter.setRepoSlug('repo')
    thread = fake.addThread(pr155Body('hidden', BOT_ID, HEAD12), { author: fake.bot })
    ids = {}
    ids.PASTE = fake.addComment(thread.id, HISTORY_PASTE, { author: DEV_A_AUTHOR }).id
    ids.NO_DECISION = fake.addComment(thread.id, answerWithMarker(BOT_NO_DECISION, String(ids.PASTE)), { author: fake.bot }).id
    ids.OWNER_Q = fake.addComment(thread.id, mention(OWNER_Q_TEXT), { parent: ids.NO_DECISION, author: DEV_A_AUTHOR }).id
    if (upTo === 'DEV_B') {
      ids.ANSWER_1 = fake.addComment(thread.id, answerWithMarker(ANSWER_1_TEXT, String(ids.OWNER_Q)), { author: fake.bot }).id
      ids.WHY_3 = fake.addComment(thread.id, mention(WHY_3_TEXT), { parent: ids.ANSWER_1, author: DEV_A_AUTHOR }).id
      ids.DEV_B = fake.addComment(thread.id, DEV_B_TEXT, { parent: ids.ANSWER_1, author: DEV_B_AUTHOR }).id
    }
    seeded = Math.max(...Object.values(ids))
  },
  reply(text, decisions) { replyText = text; replyDecisions = decisions },
  async run() { last = (await review(adapter, '7', false, undefined, 'off', false, 'repo')) as unknown as Record<string, any> },
  commentId: (k: CommentKey) => String(ids[k]),
  newAnswers: () => thread.comments.filter(c => c.id > seeded && c.author.id === fake.bot.id && parseAnswerMarker(c.content)).map(c => c.content),
  body: () => thread.comments[0].content,
  record: () => last!,
  replySystems: () => completeStructured.mock.calls.filter(c => c[2]?.properties?.through).map(c => String(c[0])),
  replyCalls: () => completeStructured.mock.calls.filter(c => c[2]?.properties?.through).length,
  signed: () => verifyAny(harness.body(), BOT_ID) !== null && harness.body().startsWith(COMPACT_HEADER),
}

beforeEach(() => {
  vi.clearAllMocks()
  completeStructured.mockReset()
  completeStructured.mockImplementation(async (_system: string, _user: unknown, schema: any) => {
    const props = schema?.properties ?? {}
    if (!props.through) throw new Error('unexpected model call')
    const through = (props.through.enum as string[]).at(-1)!
    return {
      object: { through, text: replyText, decisions: replyDecisions.map(d => ({ id: d.id, action: 'ignore', comment_id: String(ids[d.on]), quote: d.quote, matched_by: 'id' })) },
      usage: { input_tokens: 100, output_tokens: 50 },
    }
  })
  vi.mocked(loadPrompt).mockResolvedValue({ content: 'System prompt here', source: 'repo' } as never)
  vi.mocked(fetchContext).mockResolvedValue([])
  logSpy.mockImplementation(() => {})
  warnSpy.mockImplementation(() => {})
  last = undefined
})

describe('Azure DevOps', () => {
  replayScenarios(harness)
})
