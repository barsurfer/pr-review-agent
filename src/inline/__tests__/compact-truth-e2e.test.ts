import { describe, vi, beforeEach } from 'vitest'

const cfg = vi.hoisted(() => ({
  llmProvider: 'anthropic',
  vcsProvider: 'bitbucket',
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
import { COMPACT_HEADER } from '../compact-rows.js'
import { parseAnswerMarker } from '../markers.js'
import { verifyAny } from '../state.js'
import { makeFake, ME, type Fake } from './fake-bitbucket.js'
import { BOT_NO_DECISION, DEV_A, DEV_B, HISTORY_PASTE, OWNER_Q_TEXT, WHY_3_TEXT, ANSWER_1_TEXT, DEV_B_TEXT, answerWithMarker, pr155Body, replayScenarios, type CommentKey, type ReplayDecision, type ReplayHarness } from './pr155-replay.js'

const HEAD = 'd85fe07f0fa4' + '0'.repeat(28)
const DEV_A_ID = 'dev-a'
const DEV_B_ID = 'dev-b'
const DIFF = ['diff --git a/src/one.ts b/src/one.ts', 'new file mode 100644', 'index 0000000..1111111', '--- /dev/null', '+++ b/src/one.ts', '@@ -0,0 +1,2 @@', '+export const a = 1', '+export const b = 2', ''].join('\n')

vi.spyOn(console, 'log').mockImplementation(() => {})
vi.spyOn(console, 'warn').mockImplementation(() => {})

let fake: Fake
let last: Record<string, any> | undefined
let ids: Record<string, number> = {}
let seeded = 0
let replyText = ''
let replyDecisions: ReplayDecision[] = []

const mention = (text: string): string => `@review-bot ${text}`

const harness: ReplayHarness = {
  seed(upTo) {
    fake = makeFake()
    fake.hooks.head = HEAD
    fake.hooks.diff = DIFF
    fake.hooks.files = [{ path: 'src/one.ts', status: 'added' }]
    const root = fake.add({ body: pr155Body('visible', ME, HEAD.slice(0, 12)), authorIds: [ME] })
    ids = {}
    ids.PASTE = fake.add({ parentId: root, body: HISTORY_PASTE, authorIds: [DEV_A_ID], name: DEV_A })
    ids.NO_DECISION = fake.add({ parentId: root, body: answerWithMarker(BOT_NO_DECISION, String(ids.PASTE)), authorIds: [ME] })
    ids.OWNER_Q = fake.add({ parentId: ids.NO_DECISION, body: mention(OWNER_Q_TEXT), authorIds: [DEV_A_ID], name: DEV_A })
    if (upTo === 'DEV_B') {
      ids.ANSWER_1 = fake.add({ parentId: root, body: answerWithMarker(ANSWER_1_TEXT, String(ids.OWNER_Q)), authorIds: [ME] })
      ids.WHY_3 = fake.add({ parentId: ids.ANSWER_1, body: mention(WHY_3_TEXT), authorIds: [DEV_A_ID], name: DEV_A })
      ids.DEV_B = fake.add({ parentId: ids.ANSWER_1, body: DEV_B_TEXT, authorIds: [DEV_B_ID], name: DEV_B })
    }
    seeded = Math.max(...Object.values(ids))
  },
  reply(text, decisions) { replyText = text; replyDecisions = decisions },
  async run() { last = (await review(fake.adapter, '7', false, undefined, 'off')) as unknown as Record<string, any> },
  commentId: (k: CommentKey) => String(ids[k]),
  newAnswers: () => fake.comments.filter(c => c.id > seeded && c.authorIds[0] === ME && parseAnswerMarker(c.body)).map(c => c.body),
  body: () => fake.comments.find(c => !c.parentId && c.body.startsWith(COMPACT_HEADER))!.body,
  record: () => last!,
  replySystems: () => completeStructured.mock.calls.filter(c => c[2]?.properties?.through).map(c => String(c[0])),
  replyCalls: () => completeStructured.mock.calls.filter(c => c[2]?.properties?.through).length,
  signed: () => verifyAny(harness.body(), ME) !== null,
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
  last = undefined
})

describe('Bitbucket', () => {
  replayScenarios(harness)
})
