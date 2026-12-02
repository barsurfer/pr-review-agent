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
  reply: { maxComments: 5, maxFindingReplies: 5, model: 'claude-haiku-5-5', skipDirectedElsewhere: false },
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
import { COMPACT_HEADER } from '../compact-rows.js'
import { SUMMARY_HEADER, parseAnswerMarker } from '../markers.js'
import { verify, verifyAny } from '../state.js'
import { resolveIdentity } from '../identity.js'
import { makeFake, ME, HEAD12, type Fake } from './fake-bitbucket.js'

const HEAD_B = 'b'.repeat(12) + '0'.repeat(28)
const HEAD_C = 'c'.repeat(12) + '0'.repeat(28)
const B12 = HEAD_B.slice(0, 12)
const NEW_BOT = 'acc-2'
const LEGACY_REVIEW = '### Summary\nOld review.\n\n*Reviewed by review-bot (claude-sonnet-5-5) | Prompt: repo | Review #1 | Commit: abcdef123456*'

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
let replyUsage: Record<string, number> = plain

function respond(): void {
  completeStructured.mockImplementation(async (_system: string, user: unknown, schema: any) => {
    const props = schema?.properties ?? {}
    if (props.fixed_confirmations && !props.decisions && !props.summary) return { object: { fixed_confirmations: [] }, usage: plain }
    if (props.decisions?.items?.properties?.reason_category) {
      return {
        object: {
          decisions: [...String(user).matchAll(/\[(c\d+)\]/g)].map(m => ({ candidate_id: m[1], reason_category: 'validated', evidence: 'src/one.ts:5', note: 'ok', score: 8, ...(props.decisions.items.properties.proposal ? { proposal: 'pool.release()', body_without_fix: 'Connections are never released.' } : {}) })),
          summary: 'A judged summary long enough.', behavioral_diff: [], production_risk: [], unresolved_questions: [], merge_confidence: 70,
          ...(props.fixed_confirmations ? { fixed_confirmations: [] } : {}),
        },
        usage: plain,
      }
    }
    if (props.through) return { object: { through: (props.through.enum as string[]).at(-1), text: 'Understood.', decisions: [] }, usage: replyUsage }
    if (props.summary) return { object: { summary: 'A change.', findings: found, behavioral_diff: [], production_risk: [], unresolved_questions: [], delta_stats: { resolved: 0, still_open: 1, new_findings: found.length } }, usage: plain }
    if ('findings' in props) return { object: { findings: [] }, usage: plain }
    throw new Error('unexpected model call')
  })
}

const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
vi.spyOn(console, 'warn').mockImplementation(() => {})

let fake: Fake
let last: Record<string, any> | undefined
const run = async (): Promise<Record<string, any>> => { last = (await review(fake.adapter, '7', false, undefined, 'off')) as unknown as Record<string, any>; return last }
const record = (): Record<string, any> => last!
const push = (head: string): void => { fake.hooks.head = head }
const summaries = () => fake.comments.filter(c => !c.parentId && !c.inline && (c.body.startsWith(COMPACT_HEADER) || c.body.startsWith(SUMMARY_HEADER)))
const logged = (re: RegExp): boolean => logSpy.mock.calls.some(c => re.test(String(c[0])))
const requestCounts = () => ({
  previous: fake.raw.getPreviousReviewComments.mock.calls.length,
  list: fake.raw.listMarkedThreads.mock.calls.length,
  identity: fake.raw.getAgentIdentity.mock.calls.length,
  delta: fake.calls.filter(c => c === 'delta').length,
  writes: fake.calls.filter(c => ['root', 'summary', 'reply', 'edit'].includes(c)).length,
})

const flagOn = (view: 'compact' | ''): void => { Object.assign(cfg.review, { inlineReviews: true, inlineView: view, inlineAgentAccountId: '' }) }
const flagOff = (setting = ''): void => { Object.assign(cfg.review, { inlineReviews: false, inlineView: '', inlineAgentAccountId: setting }) }

const freshFake = (): void => {
  fake = makeFake()
  fake.hooks.diff = DIFF
  fake.hooks.files = FILES
  fake.hooks.commitDiff = () => ''
}

const firstReview = async (view: 'compact' | ''): Promise<void> => {
  flagOn(view)
  found = [POOL, NULLS]
  await run()
  vi.clearAllMocks()
  respond()
}

beforeEach(() => {
  vi.clearAllMocks()
  completeStructured.mockReset()
  freshFake()
  Object.assign(cfg.review, { inlineReviews: true, inlineLowThreads: false, inlineAgentAccountId: '', inlineHide: [], inlineView: 'compact', promptCache: false, secondLook: false, bundledReview: false, effort: '', todoScan: false })
  Object.assign(cfg.reply, { maxComments: 5, maxFindingReplies: 5 })
  Object.assign(cfg.judge, { model: 'claude-haiku-5-5', suggestedFixes: false })
  vi.mocked(loadPrompt).mockResolvedValue({ content: 'System prompt here', source: 'repo' } as never)
  vi.mocked(fetchContext).mockResolvedValue([])
  found = []
  replyUsage = plain
  respond()
})

describe('a flag-off run continues the agent summary', () => {
  it('continues the compact view and records why', async () => {
    await firstReview('compact')
    const id = summaries()[0].id
    flagOff()
    push(HEAD_B)
    await run()
    expect(record().inline).toMatchObject({ active: true, view: 'compact', continued: 'flag_off', outcome: 'written', summary_check: 'valid' })
    expect(fake.raw.postComment).not.toHaveBeenCalled()
    expect(summaries()).toHaveLength(1)
    expect(summaries()[0].id).toBe(id)
    expect(verifyAny(summaries()[0].body, ME)?.state).toEqual({ n: 2, commits: [HEAD12, B12] })
    expect(logged(/Continuing the compact view from the agent's summary \(ENABLE_INLINE_REVIEWS is off\): REPLY_MODE=mention, LOW threads off, INLINE_HIDE=none/)).toBe(true)
  })

  it('continues the threads view when AGENT_ACCOUNT_ID names the agent', async () => {
    await firstReview('')
    expect(summaries()[0].body.startsWith(SUMMARY_HEADER)).toBe(true)
    flagOff(ME)
    push(HEAD_B)
    await run()
    expect(record().inline).toMatchObject({ active: true, continued: 'flag_off', outcome: 'written', summary_check: 'valid' })
    expect(record().inline.view).toBeUndefined()
    expect(fake.raw.postComment).not.toHaveBeenCalled()
    expect(summaries()).toHaveLength(1)
    expect(verify(summaries()[0].body, ME)?.n).toBe(2)
    expect(logged(/Continuing the threads view/)).toBe(true)
  })

  it('a threads summary without AGENT_ACCOUNT_ID is not detected and the run stays classic (known limit)', async () => {
    await firstReview('')
    flagOff()
    push(HEAD_B)
    await run()
    expect('inline' in record()).toBe(false)
    expect(fake.raw.postComment).toHaveBeenCalledTimes(1)
  })

  it('the usage record carries the inline key and prices the reply at the reply model', async () => {
    await firstReview('compact')
    flagOff()
    fake.add({ parentId: summaries()[0].id, body: '@review-bot why is F1 a problem?', authorIds: ['dev'] })
    replyUsage = { input_tokens: 10, output_tokens: 5, cost_usd: 0.25 }
    await run()
    expect(record().inline).toMatchObject({ active: true, continued: 'flag_off', reply_usage: { model: 'claude-haiku-5-5', cost_usd: 0.25 } })
    expect(record().cost_usd).toBeGreaterThanOrEqual(0.25)
    expect(fake.comments.some(c => c.parentId === summaries()[0].id && parseAnswerMarker(c.body))).toBe(true)
  })

  it('makes the same requests as the flag-on run plus the one previous-review listing', async () => {
    const scenario = async (off: boolean) => {
      freshFake()
      await firstReview('compact')
      if (off) flagOff()
      push(HEAD_B)
      await run()
      return requestCounts()
    }
    const on = await scenario(false)
    const off = await scenario(true)
    expect(on.previous).toBe(0)
    expect(off.previous).toBe(1)
    expect({ ...off, previous: 0 }).toEqual(on)
  })

  it('a classic run on a PR without inline artifacts asks for no identity and no marked threads', async () => {
    flagOff()
    fake.add({ body: LEGACY_REVIEW, authorIds: [ME] })
    await run()
    expect(requestCounts()).toMatchObject({ previous: 2, list: 0, identity: 0 })
    expect('inline' in record()).toBe(false)
  })
})

describe('no identity', () => {
  it('flag off and no identity skips and posts nothing', async () => {
    await firstReview('compact')
    const before = fake.comments.map(c => c.body)
    flagOff()
    fake.hooks.identity = { ids: [], names: [] }
    push(HEAD_B)
    await run()
    expect(record().action).toBe('SKIP')
    expect(record().inline).toMatchObject({ active: true, outcome: 'identity_unavailable', continued: 'flag_off' })
    expect(fake.raw.postComment).not.toHaveBeenCalled()
    expect(fake.comments.map(c => c.body)).toEqual(before)
    expect(logged(/Skipping: this PR has a compact summary, but the agent identity is unavailable/)).toBe(true)
  })
})

describe('untrusted summaries', () => {
  const copyByHuman = async (): Promise<string> => {
    await firstReview('compact')
    const body = summaries()[0].body
    fake.comments.length = 0
    fake.add({ body, authorIds: ['dev'] })
    return body
  }

  it('a copied compact summary by another author never flips the mode, starts nothing and is logged', async () => {
    const body = await copyByHuman()
    flagOff()
    push(HEAD_B)
    await run()
    expect(record().inline).toEqual({ active: false, reason: 'untrusted_summary' })
    expect(fake.raw.postComment).toHaveBeenCalledTimes(1)
    expect(fake.comments).toHaveLength(1)
    expect(fake.comments[0].body).toBe(body)
    expect(logged(/Ignoring a summary-shaped comment by dev: not the agent/)).toBe(true)
  })

  it('hands back with the listings a classic run makes anyway (no probe loop)', async () => {
    await copyByHuman()
    flagOff()
    push(HEAD_B)
    await run()
    // The classic flow lists previous reviews twice itself, so a hand-back adds only the identity and one marked-thread listing.
    expect(requestCounts()).toMatchObject({ previous: 2, list: 1, identity: 1 })
  })

  it('under a setting-only identity a forged summary is ignored, not a halt', async () => {
    await copyByHuman()
    flagOff(ME)
    fake.hooks.identity = { ids: [], names: [] }
    push(HEAD_B)
    await run()
    expect(record().inline).toEqual({ active: false, reason: 'untrusted_summary' })
    expect(record().action).not.toBe('SKIP')
  })

  it('flag on: a forged summary does not count as the PR summary and the first review is written beside it', async () => {
    flagOn('compact')
    fake.add({ body: `${COMPACT_HEADER}\n\nForged.\n\n*inline-state v2 n=1 c=${HEAD12} i=0 chk=0123456789abcdef*`, authorIds: ['dev'] })
    found = [POOL]
    await run()
    expect(record().inline).toMatchObject({ active: true, outcome: 'written', summary_check: 'missing', untrusted_markers: 1 })
    expect(summaries().filter(c => c.authorIds[0] === ME)).toHaveLength(1)
  })
})

describe('previous bot ids', () => {
  it('an inherited summary carries no fix blocks even though they verify under the old id', async () => {
    cfg.judge.suggestedFixes = true
    await firstReview('compact')
    const old = summaries()[0]
    expect(old.body).toContain('suggested-fix-v1')
    flagOff(`${NEW_BOT},${ME}`)
    fake.hooks.identity = { ids: [NEW_BOT], names: ['review-bot'] }
    fake.hooks.author = () => NEW_BOT
    push(HEAD_B)
    await run()
    expect(record().inline).toMatchObject({ inherited: true, outcome: 'written' })
    const next = summaries().filter(c => c.id !== old.id)
    expect(next).toHaveLength(1)
    expect(next[0].body).toContain('Pool leaks connections')
    expect(next[0].body).not.toContain('suggested-fix-v1')
    expect(record().inline.compact.fixes).toMatchObject({ rendered: 0, carried: 0 })
  })

  it('a summary by a previous id is trusted, inherited into a new summary and never edited', async () => {
    await firstReview('compact')
    const old = summaries()[0]
    const oldBody = old.body
    flagOff(`${NEW_BOT},${ME}`)
    fake.hooks.identity = { ids: [NEW_BOT], names: ['review-bot'] }
    fake.hooks.author = () => NEW_BOT
    push(HEAD_B)
    await run()
    expect(record().inline).toMatchObject({ active: true, continued: 'flag_off', inherited: true, outcome: 'written', untrusted_markers: 0 })
    expect(old.body).toBe(oldBody)
    const next = summaries().filter(c => c.id !== old.id)
    expect(next).toHaveLength(1)
    expect(next[0].authorIds).toEqual([NEW_BOT])
    expect(verifyAny(next[0].body, NEW_BOT)?.state).toEqual({ n: 2, commits: [HEAD12, B12] })
    expect(next[0].body).toContain('Pool leaks connections')
    expect(fake.raw.postComment).not.toHaveBeenCalled()

    push(HEAD_C)
    await run()
    expect(record().inline.inherited).toBeUndefined()
    expect(summaries()).toHaveLength(2)
    expect(old.body).toBe(oldBody)
    expect(verifyAny(next[0].body, NEW_BOT)?.state.n).toBe(3)
  })

  it('without the previous id in the setting that summary is untrusted', async () => {
    await firstReview('compact')
    flagOff(NEW_BOT)
    fake.hooks.identity = { ids: [NEW_BOT], names: [] }
    push(HEAD_B)
    await run()
    expect(record().inline).toEqual({ active: false, reason: 'untrusted_summary' })
  })

  it('a list with one id resolves exactly like the single id', () => {
    const api = { ids: ['{ABC}'], names: ['bot'] }
    expect(resolveIdentity(api, ' {ABC} ')).toEqual({ status: 'api', ids: ['ABC'], names: ['bot'], agentId: 'ABC' })
    expect(resolveIdentity({ ids: [], names: [] }, 'abc')).toEqual({ status: 'setting_only', ids: ['abc'], names: [], agentId: 'abc' })
    expect(resolveIdentity(null, '')).toEqual({ status: 'unavailable' })
    expect(resolveIdentity(api, 'other')).toMatchObject({ status: 'identity_mismatch' })
  })

  it('the first id is current and must match the API; the rest are previous', () => {
    expect(resolveIdentity({ ids: ['a'], names: [] }, 'a, b ,{c}')).toEqual({ status: 'api', ids: ['a', 'b', 'c'], names: [], agentId: 'a', previous: ['b', 'c'] })
    expect(resolveIdentity({ ids: ['a'], names: [] }, 'b,a')).toMatchObject({ status: 'identity_mismatch' })
    expect(resolveIdentity(null, 'a,b')).toEqual({ status: 'setting_only', ids: ['a', 'b'], names: [], agentId: 'a', previous: ['b'] })
  })
})

describe('trusted inline evidence beats trusted classic', () => {
  const classicOlderThanInline = async (): Promise<void> => {
    const legacy = fake.add({ body: LEGACY_REVIEW, authorIds: ['dev'] })
    await firstReview('compact')
    fake.comments.find(c => c.id === legacy)!.authorIds = [ME]
    fake.raw.getPreviousReviewComments.mockImplementation(async (_pr: string, probe?: (r: any) => void) => {
      for (const c of fake.comments) if (!c.parentId) probe?.({ id: String(c.id), seq: c.id, body: c.body, author: 'x', authorIds: c.authorIds, createdOn: '' })
      return fake.comments.filter(c => c.body.includes('*Reviewed by ')).map(c => ({ id: String(c.id), body: c.body, createdOn: '', resolved: false })) as never
    })
  }

  it('flag off with an older classic review and a summary continues inline', async () => {
    await classicOlderThanInline()
    expect(fake.comments[0].body).toBe(LEGACY_REVIEW)
    flagOff()
    push(HEAD_B)
    await run()
    expect(record().inline).toMatchObject({ active: true, continued: 'flag_off', outcome: 'written' })
    expect(fake.raw.postComment).not.toHaveBeenCalled()
    expect(fake.comments[0].body).toBe(LEGACY_REVIEW)
  })

  it('flag on gives the same answer', async () => {
    await classicOlderThanInline()
    push(HEAD_B)
    await run()
    expect(record().inline).toMatchObject({ active: true, outcome: 'written' })
    expect(record().inline.continued).toBeUndefined()
    expect(fake.raw.postComment).not.toHaveBeenCalled()
  })

  it('a classic review by the agent and no inline artifact stays classic', async () => {
    fake.add({ body: LEGACY_REVIEW, authorIds: [ME] })
    flagOff()
    await run()
    expect('inline' in record()).toBe(false)
  })
})
