import { describe, it, expect, vi, beforeEach } from 'vitest'

const cfg = vi.hoisted(() => ({
  llmProvider: 'anthropic',
  vcsProvider: 'bitbucket',
  llmApiKey: 'k',
  agentIdentity: 'review-bot',
  anthropic: { model: 'claude-sonnet-5-5', maxRetries: 1, maxInputTokens: 250000, maxTokens: 64000, extraPassMaxTokens: 0 },
  judge: { model: 'claude-haiku-5-5', maxRetries: 1, effort: '', policy: { keepMinor: true, keepUnverified: true }, fileContext: false, suggestedFixes: false },
  breadth: { enabled: false, model: '', effort: '', minFiles: 1, minUntouched: 0, benchmarkDeadlineSeconds: 840, judgeReserveSeconds: 270, passDeadline: false },
  lenses: { enabled: false, list: 'rel', model: '', recommend: false, sections: '', everyReview: true },
  reply: { maxComments: 5, maxFindingReplies: 5, model: 'claude-haiku-5-5', skipDirectedElsewhere: false, mode: undefined as string | undefined },
  review: {
    inlineReviews: true, inlineLowThreads: false, inlineAgentAccountId: '', inlineHide: [] as string[], inlineView: undefined as string | undefined,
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
import type { ReviewObject } from '../../review/formatter.js'
import { COMPACT_HEADER, helpLine, parseCompactBody } from '../compact-rows.js'
import { parseAnswerMarker, SUMMARY_HEADER } from '../markers.js'
import { makeFake, ME, type Fake } from './fake-bitbucket.js'

const HEAD_B = 'b'.repeat(12) + '0'.repeat(28)
const bulk = (path: string, n: number): string => [
  `diff --git a/${path} b/${path}`, 'new file mode 100644', 'index 0000000..1111111', '--- /dev/null', `+++ b/${path}`, `@@ -0,0 +1,${n} @@`,
  ...Array.from({ length: n }, (_, i) => `+export const ${path.replace(/\W/g, '_')}_${i} = ${i}`), '',
].join('\n')
const PATHS = ['src/one.ts', 'src/two.ts']
const DIFF = PATHS.map(p => bulk(p, 40)).join('')
const FILES = PATHS.map(path => ({ path, status: 'added' }))
type F = ReviewObject['findings'][number]
const POOL: F = { severity: 'HIGH', title: 'Pool leaks connections', file: 'src/one.ts', lines: '5', body: 'Connections are never released.' }
const NULLS: F = { severity: 'MEDIUM', title: 'Missing null check on user', file: 'src/two.ts', lines: '10', body: 'The user can be null here.' }
const plain = { input_tokens: 100, output_tokens: 50 }

let found: F[] = []
let decisions: Array<Record<string, string>> = []

function respond(): void {
  completeStructured.mockImplementation(async (_system: string, user: unknown, schema: any) => {
    const props = schema?.properties ?? {}
    if (props.decisions?.items?.properties?.reason_category) {
      const ids = [...String(user).matchAll(/\[(c\d+)\]/g)].map(m => m[1])
      return { object: { decisions: ids.map(id => ({ candidate_id: id, reason_category: 'validated', evidence: 'src/one.ts:5', note: 'ok', score: 8 })), summary: 'A judged summary long enough.', behavioral_diff: [], production_risk: [], unresolved_questions: [], merge_confidence: 70 }, usage: plain }
    }
    if (props.answers) {
      const targets: string[] = props.answers.items.properties.id.enum
      const pending: string[] = props.answers.items.properties.through.enum
      return { object: { answers: targets.map((id, i) => ({ id, through: pending[Math.min(i, pending.length - 1)], text: 'Because it leaks.' })) }, usage: plain }
    }
    if (props.through) {
      const through = props.through.enum.at(-1)
      return { object: { through, text: 'Understood.', decisions: decisions.map(d => ({ ...d, comment_id: through })) }, usage: plain }
    }
    if (props.summary) return { object: { summary: 'A change.', findings: found, behavioral_diff: [], production_risk: [], unresolved_questions: [], delta_stats: { resolved: 0, still_open: 0, new_findings: found.length } }, usage: plain }
    throw new Error('unexpected model call')
  })
}

vi.spyOn(console, 'log').mockImplementation(() => {})
const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

let fake: Fake
const run = async (force: 'off' | 'clean' | 're-review' = 'off') => (await review(fake.adapter, '7', false, undefined, force)) as unknown as Record<string, any>
const replyCalls = (): number => completeStructured.mock.calls.filter(c => c[2]?.properties?.answers || c[2]?.properties?.through).length
const summary = () => fake.comments.find(c => !c.parentId && !c.inline && (c.body.startsWith(SUMMARY_HEADER) || c.body.startsWith(COMPACT_HEADER)))!
const rootId = (title: string): number => fake.comments.find(c => c.inline && c.body.includes(title))!.id
const ask = (parentId: number, body: string): number => fake.add({ parentId, body, authorIds: ['dev'] })
const warned = (text: string): boolean => warn.mock.calls.some(c => String(c[0]).includes(text))
const answersUnder = (id: number) => fake.comments.filter(c => c.parentId === id && c.authorIds[0] === ME && parseAnswerMarker(c.body))
const notes = () => fake.comments.filter(c => c.body.includes('Replies paused on'))

beforeEach(() => {
  vi.clearAllMocks()
  completeStructured.mockReset()
  warn.mockClear()
  fake = makeFake()
  fake.hooks.diff = DIFF
  fake.hooks.files = FILES
  fake.hooks.commitDiff = () => ''
  Object.assign(cfg.review, { inlineReviews: true, inlineLowThreads: false, inlineView: undefined, inlineHide: [] })
  Object.assign(cfg.reply, { maxComments: 5, maxFindingReplies: 5, mode: undefined })
  vi.mocked(loadPrompt).mockResolvedValue({ content: 'System prompt here', source: 'repo' } as never)
  vi.mocked(fetchContext).mockResolvedValue([])
  found = [POOL, NULLS]
  decisions = []
  respond()
})

describe('threads view', () => {
  it('mention: a finding-thread question needs a mention, a summary question too', async () => {
    cfg.reply.mode = 'mention'
    await run()
    completeStructured.mockClear()
    ask(rootId('Pool leaks'), 'Why is this a problem?')
    ask(summary().id, 'Why is this rated so?')
    await run()
    expect(replyCalls()).toBe(0)
    expect(fake.comments.filter(c => c.authorIds[0] === ME && parseAnswerMarker(c.body))).toHaveLength(0)

    const q = ask(rootId('Pool leaks'), '@review-bot why is this a problem?')
    await run()
    expect(replyCalls()).toBe(1)
    expect(answersUnder(rootId('Pool leaks'))).toHaveLength(1)
    expect(parseAnswerMarker(answersUnder(rootId('Pool leaks'))[0].body)).toMatchObject({ through: String(q) })
  })

  it('mention: the limit note appears only for a mentioning question', async () => {
    cfg.reply.mode = 'mention'
    cfg.reply.maxFindingReplies = 1
    await run()
    const root = rootId('Pool leaks')
    ask(root, '@review-bot first?')
    await run()
    expect(answersUnder(root)).toHaveLength(1)

    ask(root, 'a plain follow-up')
    await run()
    expect(notes()).toHaveLength(0)

    ask(root, '@review-bot second?')
    await run()
    expect(notes()).toHaveLength(1)
  })

  it('mention: a bare-uuid identity warns once with the Threads view text; on does not', async () => {
    cfg.reply.mode = 'mention'
    await run()
    expect(warn.mock.calls.filter(c => String(c[0]).startsWith('  Threads view: none of the agent ids looks like a mention id'))).toHaveLength(1)

    warn.mockClear()
    cfg.reply.mode = 'on'
    await run()
    expect(warned('Threads view')).toBe(false)
  })

  it('on: a plain reply under the finding is answered as today', async () => {
    cfg.reply.mode = 'on'
    await run()
    ask(rootId('Pool leaks'), 'Why is this a problem?')
    await run()
    expect(replyCalls()).toBe(1)
  })

  it('off: no reply call, no notes, no status lookups, and a review still posts', async () => {
    cfg.reply.mode = 'off'
    cfg.reply.maxFindingReplies = 1
    await run()
    const posted = fake.comments.length
    ask(rootId('Pool leaks'), '@review-bot why?')
    ask(rootId('Pool leaks'), '@review-bot and why again?')
    ask(summary().id, '@review-bot summary?')
    fake.calls.length = 0
    const r = await run()
    expect(replyCalls()).toBe(0)
    expect(notes()).toHaveLength(0)
    expect(fake.calls).not.toContain('delta')
    expect(r.action).toBe('DEDUP_SKIP')
    expect(r.skip_reason).toBe('head already reviewed; replies are off (REPLY_MODE=off)')
    expect(fake.comments.length).toBe(posted + 3)

    fake.hooks.head = HEAD_B
    const again = await run()
    expect(['RE_REVIEW', 'REVIEW']).toContain(again.action)
    expect(replyCalls()).toBe(0)
  })

  it('the record carries reply_mode only when the setting is set', async () => {
    expect((await run()).reply_mode).toBeUndefined()
    cfg.reply.mode = 'mention'
    expect((await run()).reply_mode).toBe('mention')
  })
})

describe('compact view', () => {
  beforeEach(() => { cfg.review.inlineView = 'compact' })
  const row = (id: string) => parseCompactBody(summary().body).findings.find(f => f.id === id)!
  const decide = { id: 'F2', action: 'ignore', quote: 'F2 is by design.', matched_by: 'id' }

  it('on: a plain "F2 is by design." is answered and recorded through the gates', async () => {
    cfg.reply.mode = 'on'
    await run()
    decisions = [decide]
    ask(summary().id, 'F2 is by design.')
    const r = await run()
    expect(r.action).toBe('REPLY')
    expect(row('F2').status).toBe('ignored')
    expect(answersUnder(summary().id)[0].body).toContain('*Recorded: F2')
  })

  it('unset keeps ignoring a reply with no mention', async () => {
    await run()
    decisions = [decide]
    ask(summary().id, 'F2 is by design.')
    await run()
    expect(replyCalls()).toBe(0)
    expect(row('F2').status).toBe('open')
  })

  it('off: no call, no decisions, no help line, and earlier rows are kept', async () => {
    await run()
    expect(summary().body).toContain(helpLine('mention'))
    decisions = [decide]
    ask(summary().id, '@review-bot F2 is by design.')
    await run()
    expect(row('F2').status).toBe('ignored')
    completeStructured.mockClear()

    cfg.reply.mode = 'off'
    ask(summary().id, '@review-bot F1 is by design too.')
    fake.hooks.head = HEAD_B
    const r = await run()
    expect(replyCalls()).toBe(0)
    expect(r.inline.compact.decisions).toEqual([])
    expect(summary().body).not.toContain(helpLine('mention'))
    expect(row('F2').status).toBe('ignored')
    expect(row('F1').status).toBe('open')
  })

  it('off: a same-head rerun skips with the replies-off reason and does not warn about mention ids', async () => {
    cfg.reply.mode = 'off'
    await run()
    ask(summary().id, '@review-bot hello')
    const r = await run()
    expect(replyCalls()).toBe(0)
    expect(r.skip_reason).toBe('head already reviewed; replies are off (REPLY_MODE=off)')
    expect(warned('Compact view: none of the agent ids')).toBe(false)
  })

  it('unset warns about a bare id; on does not', async () => {
    await run()
    expect(warned('Compact view: none of the agent ids')).toBe(true)
    warn.mockClear()
    cfg.reply.mode = 'on'
    await run()
    expect(warned('Compact view: none of the agent ids')).toBe(false)
  })
})

describe('threads summary thread', () => {
  it('mention: a summary-thread question with a mention is answered, without one it is not', async () => {
    cfg.reply.mode = 'mention'
    await run()
    ask(summary().id, 'Why is this rated so?')
    await run()
    expect(answersUnder(summary().id)).toHaveLength(0)
    ask(summary().id, '@review-bot why is this rated so?')
    await run()
    expect(answersUnder(summary().id)).toHaveLength(1)
  })
})

describe('compact help line and folds under REPLY_MODE', () => {
  beforeEach(() => { cfg.review.inlineView = 'compact' })
  const row = (id: string) => parseCompactBody(summary().body).findings.find(f => f.id === id)!
  const writes = (): number => fake.calls.filter(c => ['root', 'summary', 'reply', 'edit'].includes(c)).length

  it('switching to off removes the help line on a same-head run, switching back restores it, and a no-change run writes nothing', async () => {
    await run()
    expect(summary().body).toContain(helpLine('mention'))
    const before = writes()
    await run()
    expect(writes()).toBe(before)

    cfg.reply.mode = 'off'
    await run()
    expect(summary().body).not.toContain(helpLine('mention'))
    const afterOff = writes()
    await run()
    expect(writes()).toBe(afterOff)

    cfg.reply.mode = 'mention'
    await run()
    expect(summary().body).toContain(helpLine('mention'))
  })

  it('a switch between on and mention rewrites the help line once', async () => {
    cfg.reply.mode = 'on'
    await run()
    expect(summary().body).toContain(helpLine('on'))
    expect(summary().body).not.toContain(helpLine('mention'))
    const before = writes()
    await run()
    expect(writes()).toBe(before)

    cfg.reply.mode = 'mention'
    await run()
    expect(summary().body).toContain(helpLine('mention'))
    expect(summary().body).not.toContain(helpLine('on'))
  })

  it('off still folds an earlier answer whose summary write failed', async () => {
    await run()
    decisions = [{ id: 'F2', action: 'ignore', quote: 'F2 is by design.', matched_by: 'id' }]
    ask(summary().id, '@review-bot F2 is by design.')
    fake.hooks.failEdit = n => (n >= 2 ? Object.assign(new Error('HTTP 500'), { response: { status: 500 } }) : undefined)
    await run().catch(() => undefined)
    fake.hooks.failEdit = undefined
    expect(row('F2').status).toBe('open')

    cfg.reply.mode = 'off'
    completeStructured.mockClear()
    await run()
    expect(replyCalls()).toBe(0)
    expect(row('F2').status).toBe('ignored')
    expect(summary().body).not.toContain(helpLine('mention'))
  })
})
