import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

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
import { buildReplyFooter, buildReviewFooter, renderReview, type ReviewObject } from '../../review/formatter.js'
import { AzureDevOpsAdapter } from '../../vcs/azure.js'
import { FakeAzure, sha, httpError, BOT_ID, HUMAN_ID, type FakeThread } from '../../vcs/__tests__/azure-fake.js'
import { COMPACT_HEADER, helpLine, parseCompactBody, type Finding } from '../compact-rows.js'
import { v1Summary } from './compact-v1.js'
import { parseAnswerMarker, SUMMARY_HEADER } from '../markers.js'
import { verifyAny, withState } from '../state.js'

// Azure calls retry with real backoff; the identity-failure cases need the final fallback, not the wait.
vi.mock('../../vcs/http-retry.js', async importOriginal => {
  const m = await importOriginal<typeof import('../../vcs/http-retry.js')>()
  const createVcsClients = ((...a: Parameters<typeof m.createVcsClients>) => m.createVcsClients(a[0], a[1], { ...a[2], sleep: async () => {} })) as typeof m.createVcsClients
  return { ...m, createVcsClients }
})

const M0 = sha(1), F1 = sha(2), F2 = sha(3), F3 = sha(4)
const HEAD12 = F1.slice(0, 12)
const F2_12 = F2.slice(0, 12)
const FIX_LINE = 'const pool = createPool({ max: 5 })'
const OTHER_ID = '55555555-5555-4555-8555-555555555555'

const lines = (tag: string, edit?: [number, string]): string => Array.from({ length: 40 }, (_, i) => (edit && i === edit[0] ? edit[1] : `${tag} ${i}`)).join('\n') + '\n'
const BASE: Record<string, string> = { 'src/one.ts': lines('one'), 'src/two.ts': lines('two'), 'src/three.ts': lines('three') }
const AFTER_FIX: Record<string, string> = { ...BASE, 'src/one.ts': lines('one', [5, FIX_LINE]) }

type F = ReviewObject['findings'][number]
const POOL: F = { severity: 'HIGH', title: 'Pool leaks connections', file: 'src/one.ts', lines: '5', body: 'Connections are never released.' }
const NULLS: F = { severity: 'MEDIUM', title: 'Missing null check on user', file: 'src/two.ts', lines: '10', body: 'The user can be null here.' }
const TIMEOUT: F = { severity: 'LOW', title: 'Timeout is a magic number', file: 'src/two.ts', lines: '20', body: '30000 is repeated in two places.' }

const plain = { input_tokens: 100, output_tokens: 50 }
const object = (findings: F[]): ReviewObject => ({ summary: 'A change.', findings, behavioral_diff: [], production_risk: [], unresolved_questions: [], delta_stats: { resolved: 0, still_open: 1, new_findings: findings.length } })

let found: F[] = []
let claims: Array<{ id: string; status: 'fixed' | 'still_open'; evidence: string; evidence_file?: string }> = []
let decisions: Array<{ id: string; action: 'ignore' | 'reopen'; quote: string; by?: string }> = []
let onReply: (() => void) | undefined
let replyText = 'Understood.'

function respond(): void {
  completeStructured.mockImplementation(async (_system: string, user: unknown, schema: any) => {
    const props = schema?.properties ?? {}
    const confirmations = () => ({ fixed_confirmations: props.fixed_confirmations.items.properties.id.enum.map((id: string) => ({ id, verdict: 'confirmed', evidence: 'e' })) })
    if (props.fixed_confirmations && !props.decisions && !props.summary) return { object: confirmations(), usage: plain }
    if (props.decisions?.items?.properties?.reason_category) {
      return {
        object: {
          decisions: [...String(user).matchAll(/\[(c\d+)\]/g)].map(m => ({ candidate_id: m[1], reason_category: 'validated', evidence: 'src/one.ts:5', note: 'ok', score: 8 })),
          summary: 'A judged summary long enough.', behavioral_diff: [], production_risk: [], unresolved_questions: [], merge_confidence: 70,
          ...(props.fixed_confirmations ? confirmations() : {}),
        },
        usage: plain,
      }
    }
    if (props.through) {
      onReply?.()
      const through = (props.through.enum as string[]).at(-1)!
      return { object: { through, text: replyText, decisions: decisions.map(d => ({ id: d.id, action: d.action, comment_id: through, quote: d.quote, matched_by: d.by ?? 'id' })) }, usage: plain }
    }
    if (props.summary) return { object: { ...object(found), ...(props.prior_status ? { prior_status: claims } : {}) }, usage: plain }
    if ('findings' in props) return { object: { findings: [] }, usage: plain }
    throw new Error('unexpected model call')
  })
  complete.mockResolvedValue({ text: 'A classic reply.', usage: plain })
}

const logSpy = vi.spyOn(console, 'log')
const warnSpy = vi.spyOn(console, 'warn')
const infoSpy = vi.spyOn(console, 'info')

let fake: FakeAzure
let last: Record<string, any> | undefined

function world(targetMerge = false): void {
  fake = new FakeAzure({ lastMergeSourceCommit: F1, lastMergeTargetCommit: M0 })
  fake.add(M0, [], {})
  fake.add(F1, [M0], BASE)
  fake.add(F2, [F1], AFTER_FIX)
  fake.add(F3, [F2], { ...AFTER_FIX, 'src/three.ts': lines('three', [14, 'x']) })
  clientMock.get.mockImplementation(fake.get)
  clientMock.post.mockImplementation(fake.post)
  clientMock.patch.mockImplementation(fake.patch)
  cfg.review.targetMergeCheck = targetMerge
  newAdapter(targetMerge)
}

let adapter: AzureDevOpsAdapter
function newAdapter(deltaIndex = false, agentAccountId = ''): void {
  adapter = new AzureDevOpsAdapter('https://dev.azure.com', 'org', 'proj', 'pat', '', deltaIndex, undefined, agentAccountId)
  adapter.setRepoSlug('repo')
}

const run = async (force: 'off' | 'clean' | 're-review' = 'off', dry = false) => { last = (await review(adapter, '7', dry, undefined, force, false, 'repo')) as unknown as Record<string, any>; return last }
const record = (): Record<string, any> => last!
const push = (head: string): void => { fake.pr.lastMergeSourceCommit = head }
const threadOf = (pick: (t: FakeThread) => boolean): FakeThread => fake.threads.find(pick)!
const summaryThread = (): FakeThread => threadOf(t => !t.comments[0]?.isDeleted && t.comments[0]?.content.startsWith(COMPACT_HEADER))
const body = (): string => summaryThread().comments[0].content
const rows = () => parseCompactBody(body()).findings
const rowOf = (id: string) => rows().find(f => f.id === id)!
const mention = (text: string, id: string = fake.bot.id, thread: number = summaryThread().id): number => fake.addComment(thread, `@<${id}> ${text}`).id
const plainReply = (text: string): number => fake.addComment(summaryThread().id, text).id
const botComments = (t: FakeThread = summaryThread()) => t.comments.filter(c => c !== t.comments[0] && c.author.id === fake.bot.id && parseAnswerMarker(c.content))
const replyCalls = () => completeStructured.mock.calls.filter(c => c[2]?.properties?.through)
const writeCount = (): number => fake.writes.length
const warned = (re: RegExp): number => warnSpy.mock.calls.filter(c => re.test(String(c[0]))).length
const firstReview = async (): Promise<void> => { found = [POOL, NULLS, TIMEOUT]; await run(); completeStructured.mockClear() }
const ignoreF3 = (): void => { decisions = [{ id: 'F3', action: 'ignore', quote: 'F3 is by design.' }] }

beforeEach(() => {
  vi.clearAllMocks()
  completeStructured.mockReset()
  complete.mockReset()
  respond()
  found = []
  claims = []
  decisions = []
  onReply = undefined
  replyText = 'Understood.'
  last = undefined
  delete cfg.reply.mode
  Object.assign(cfg.review, { inlineReviews: true, inlineAgentAccountId: '', inlineView: 'compact', targetMergeCheck: false, compactCrossFileFixes: false })
  Object.assign(cfg.reply, { maxComments: 5, maxFindingReplies: 5 })
  vi.mocked(loadPrompt).mockResolvedValue({ content: 'System prompt here', source: 'repo' } as never)
  vi.mocked(fetchContext).mockResolvedValue([])
  logSpy.mockImplementation(() => {})
  infoSpy.mockImplementation(() => {})
  warnSpy.mockImplementation(() => {})
  world()
})
afterEach(() => { delete cfg.reply.mode })

describe('compact on Azure DevOps', () => {
  it('1a: result_url is the summary thread link with a discussionId', async () => {
    await firstReview()
    expect(record().result_url).toBe(`https://dev.azure.com/org/proj/_git/repo/pullrequest/7?discussionId=${summaryThread().id}`)
    expect(record().result_url).toBe(record().inline.compact.summary_url)
  })

  it('1: the first review makes one non-blocking thread with the signed summary and posts no roots', async () => {
    await firstReview()
    expect(fake.threads).toHaveLength(1)
    expect(fake.threads[0].status).toBeUndefined()
    expect(fake.writes[0].data).not.toHaveProperty('status')
    expect(fake.writes.map(w => w.method)).toEqual(['POST', 'PATCH'])
    expect(fake.writes[0].data.comments[0]).toMatchObject({ parentCommentId: 0, commentType: 1 })
    expect(body().startsWith(`${COMPACT_HEADER}\n\n*Reply here and @mention this bot`)).toBe(true)
    expect(verifyAny(body(), BOT_ID)?.state).toEqual({ n: 1, commits: [HEAD12] })
    expect(record().inline).toMatchObject({ view: 'compact', outcome: 'written', identity: 'api', roots: { posted: 0 }, compact: { new: 3, rows: { open: 3 } } })
    expect(record().inline.compact.thread_full).toBeUndefined()
    expect(rows().map(r => r.id)).toEqual(['F1', 'F2', 'F3'])
    expect(body().trimEnd().split('\n').pop()).toMatch(/^\[\/\/\]: # \(inline-state v2 n=1 c=[0-9a-f]{12} o=[0-9a-f]{12}:F1.F2.F3 i=3 chk=[0-9a-f]{16}\)$/)
    expect(body()).toMatch(/<details><summary>Review history<\/summary>\n\n- Review 1 · [\s\S]*<\/details>\n\n\[\/\/\]: # \(inline-state v2 [^\n]*\)$/)
  })

  it('2: a push with a reviewer claim and a confirming judge closes F1', async () => {
    await firstReview()
    push(F2)
    found = []
    claims = [{ id: 'F1', status: 'fixed', evidence: FIX_LINE }, { id: 'F2', status: 'still_open', evidence: '' }]
    await run()
    expect(rowOf('F1')).toMatchObject({ status: 'fixed', closed: 2, evidence: FIX_LINE })
    expect(rowOf('F2').status).toBe('open')
    expect(verifyAny(body(), BOT_ID)?.state).toEqual({ n: 2, commits: [HEAD12, F2_12] })
    expect(record().inline.compact.fixed_claims).toEqual([{ id: 'F1', accepted: true, reason: 'ok' }])
  })

  it('2b: a file deleted in the push cannot be cross-file evidence, though Azure marks it only with +++ /dev/null', async () => {
    cfg.review.compactCrossFileFixes = true
    await firstReview()
    const GONE = sha(6)
    const { 'src/three.ts': _removed, ...withoutThree } = BASE
    fake.add(GONE, [F1], withoutThree)
    push(GONE)
    claims = [{ id: 'F1', status: 'fixed', evidence: 'three 14', evidence_file: 'src/three.ts' }, { id: 'F2', status: 'still_open', evidence: '', evidence_file: '' }]
    await run()
    expect(rowOf('F1').status).toBe('open')
    expect(record().inline.compact.fixed_claims).toEqual([{ id: 'F1', accepted: false, reason: 'g2', evidence_file: 'src/three.ts' }])
  })

  it('2c: a fix in another file closes F1 with COMPACT_CROSS_FILE_FIXES', async () => {
    cfg.review.compactCrossFileFixes = true
    await firstReview()
    const GUARD = 'if (!isStaffApiUrl(req.url)) {'
    const X = sha(5)
    fake.add(X, [F1], { ...BASE, 'src/three.ts': lines('three', [14, GUARD]) })
    push(X)
    found = []
    claims = [{ id: 'F1', status: 'fixed', evidence: GUARD, evidence_file: 'src/three.ts' }, { id: 'F2', status: 'still_open', evidence: '', evidence_file: '' }]
    await run()
    expect(rowOf('F1')).toMatchObject({ status: 'fixed', evidence: `three.ts: ${GUARD}` })
    expect(record().inline.compact.fixed_claims).toEqual([{ id: 'F1', accepted: true, reason: 'ok', evidence_file: 'src/three.ts' }])
    expect(record().inline.compact.cross_file_fixes).toBe(true)
  })

  it('a decision sentence with <=, [i] and _ is recorded intact and a rerun leaves the row unchanged', async () => {
    const sentence = 'F3 is intended: n <= orders.length and arr[i]_x stay.'
    await firstReview()
    mention(sentence)
    decisions = [{ id: 'F3', action: 'ignore', quote: sentence }]
    await run()
    expect(botComments()[0].content).toContain('"F3 is intended: n <= orders.length and arr\\[i\\]\\_x stay."')
    expect(rowOf('F3').reason).toBe(sentence)
    const before = body()
    await run()
    expect(body()).toBe(before)
  })

  it('3: an upper-case GUID mention is answered, recorded with its comment id and refreshed; a rerun writes nothing', async () => {
    await firstReview()
    const q = mention('F3 is by design.', fake.bot.id.toUpperCase())
    ignoreF3()
    const r = await run()
    expect(r.action).toBe('REPLY')
    expect(q).toBe(2)
    const answer = botComments()[0]
    expect(answer.id).toBe(3)
    expect(answer.parentCommentId).toBe(1)
    expect(answer.content).toContain('*Recorded: F3 · Timeout is a magic number (`src/two.ts:20`) · ignored by Jane Doe · comment 2 · "F3 is by design."*')
    expect(parseAnswerMarker(answer.content)).toMatchObject({ target: 'summary', through: '2' })
    expect(parseAnswerMarker(answer.content)!.model).toBeUndefined()
    expect(answer.content).not.toContain('claude-')
    expect(rowOf('F3')).toMatchObject({ status: 'ignored', reason: 'F3 is by design.' })
    expect(parseCompactBody(body()).ledger.seen).toBe(3)
    expect(record().inline).toMatchObject({ outcome: 'replies_only', summary: 'edited', compact: { refreshed: true } })
    const before = writeCount()
    await run()
    expect(writeCount()).toBe(before)
  })

  it('3b: empty reply text with a valid decision is answered with the Recorded line and recorded in the same run', async () => {
    await firstReview()
    mention('F3 is by design.')
    ignoreF3()
    replyText = ''
    await run()
    expect(botComments()).toHaveLength(1)
    expect(botComments()[0].content).toContain('Marked F3 as ignored.')
    expect(botComments()[0].content).toContain('*Recorded: F3 ')
    expect(rowOf('F3')).toMatchObject({ status: 'ignored' })
    expect(replyCalls()).toHaveLength(1)
    expect(parseCompactBody(body()).ledger.seen).toBe(3)
  })

  it('3c: empty reply text and no decision is resent once, then the app posts the rephrase answer and the next run asks nothing', async () => {
    await firstReview()
    mention('should we ignore F1?')
    replyText = ''
    await run()
    expect(replyCalls()).toHaveLength(2)
    expect(botComments()).toHaveLength(1)
    expect(botComments()[0].content).toContain('I could not produce an answer to this. Please rephrase it or add detail, then mention me again.')
    await run()
    expect(replyCalls()).toHaveLength(2)
  })

  it('4: a lower-case GUID mention is answered too', async () => {
    await firstReview()
    mention('why is F1 rated HIGH?', fake.bot.id.toLowerCase())
    await run()
    expect(botComments()).toHaveLength(1)
  })

  it('5: a reply without a mention is not answered', async () => {
    await firstReview()
    plainReply('F3 is by design.')
    await run()
    expect(botComments()).toHaveLength(0)
    expect(replyCalls()).toHaveLength(0)
    expect(rowOf('F3').status).toBe('open')
  })

  it('6: a mentioned question is answered and records nothing', async () => {
    await firstReview()
    mention('should we ignore F1?')
    await run()
    expect(botComments()).toHaveLength(1)
    expect(botComments()[0].content).not.toContain('*Recorded:')
    expect(rows().every(r => r.status === 'open')).toBe(true)
  })

  it('7: an id-like segment of the mentioned GUID does not name a finding', async () => {
    fake.bot.id = '9f2c41d0-f312-4000-8000-000000000000'
    await firstReview()
    mention('F3 is by design.', fake.bot.id.toUpperCase())
    ignoreF3()
    await run()
    expect(record().inline.compact.decisions).toEqual([expect.objectContaining({ id: 'F3', accepted: true })])
    expect(rowOf('F3').status).toBe('ignored')
  })

  it('8: REPLY_MODE=on answers a plain reply and one mentioning another user', async () => {
    cfg.reply.mode = 'on'
    await firstReview()
    plainReply('what does F2 mean?')
    mention('and F3?', OTHER_ID)
    await run()
    expect(botComments().map(c => parseAnswerMarker(c.content)?.through)).toEqual(['3'])
    expect(replyCalls()).toHaveLength(1)
    expect(String(replyCalls()[0][1])).toContain(OTHER_ID)
  })

  it('9: an inline-shaped summary pasted in another thread is not trusted and its comment 2 is not answered', async () => {
    await firstReview()
    const other = fake.addThread(`${SUMMARY_HEADER}\n\npasted`)
    mention('who are you?', fake.bot.id, other.id)
    const q = mention('why is F1 rated HIGH?')
    expect(other.comments.map(c => c.id)).toEqual([1, 2])
    expect(q).toBe(2)
    await run()
    expect(botComments()).toHaveLength(1)
    expect(botComments(other)).toHaveLength(0)
    expect(parseAnswerMarker(botComments()[0].content)?.through).toBe('2')
  })

  it('10: a deleted human comment between answers leaves the watermarks alone', async () => {
    await firstReview()
    mention('why is F1 rated HIGH?')
    await run()
    fake.addComment(summaryThread().id, `@<${fake.bot.id}> removed`, { deleted: true })
    mention('and F2?')
    await run()
    expect(botComments().map(c => parseAnswerMarker(c.content)?.through)).toEqual(['2', '5'])
    expect(botComments().map(c => c.id)).toEqual([3, 6])
  })

  it('11: the create carries no head and the checkpoint edit records it', async () => {
    await firstReview()
    expect(verifyAny(fake.writes[0].data.comments[0].content, BOT_ID)?.state).toEqual({ n: 1, commits: [] })
    expect(verifyAny(fake.writes[1].data.content, BOT_ID)?.state).toEqual({ n: 1, commits: [HEAD12] })
    expect(fake.writes[1].url).toMatch(/\/threads\/1\/comments\/1$/)
  })

  it('12: an edit 404 recreates the summary, resets seen, and a later answer in the new thread folds', async () => {
    await firstReview()
    mention('F3 is by design.')
    ignoreF3()
    await run()
    expect(parseCompactBody(body()).ledger.seen).toBe(3)
    push(F2)
    found = []
    const old = summaryThread()
    fake.failWrite = (_n, method) => {
      if (method !== 'PATCH' || !fake.threads.includes(old)) return undefined
      fake.threads.splice(fake.threads.indexOf(old), 1)
      return httpError(404)
    }
    await run()
    fake.failWrite = undefined
    expect(summaryThread()).not.toBe(old)
    expect(summaryThread().id).toBe(2)
    expect(parseCompactBody(body()).ledger.seen).toBe(0)
    mention('F2 is by design.')
    decisions = [{ id: 'F2', action: 'ignore', quote: 'F2 is by design.' }]
    await run()
    expect(rowOf('F2').status).toBe('ignored')
  })

  it('13: the head moving before the refresh writes nothing more, and the next run applies the decision', async () => {
    await firstReview()
    mention('F3 is by design.')
    ignoreF3()
    fake.afterWrite = () => { push(F2); fake.afterWrite = undefined }
    await run()
    expect(record().inline.outcome).toBe('head_moved_partial')
    expect(botComments()).toHaveLength(1)
    expect(rowOf('F3').status).toBe('open')
    found = []
    await run()
    expect(rowOf('F3').status).toBe('ignored')
  })

  it('13b: a fixed status named in an answer is marked as not recorded when the head moves after the answer posts', async () => {
    await firstReview()
    push(F2)
    found = []
    claims = [{ id: 'F1', status: 'fixed', evidence: FIX_LINE }]
    mention('why is F2 still open?')
    replyText = 'F1 was fixed in review 2.'
    fake.afterWrite = () => { push(F3); fake.afterWrite = undefined }
    await run()
    expect(record().inline.outcome).toBe('head_moved_partial')
    expect(botComments()).toHaveLength(1)
    expect(botComments()[0].content).toContain('F1 was fixed in review 2.')
    expect(botComments()[0].content).toContain('the status of F1 from review 2 is not recorded yet')
    expect(parseAnswerMarker(botComments()[0].content)).toMatchObject({ target: 'summary' })
    expect(record().inline.compact).toMatchObject({ answer_corrected: 'edited', reply_guard: { provisional: ['F1'] } })
    expect(rowOf('F1').status).toBe('open')
  })

  it('13c: a withdraw claim is replaced by the real state', async () => {
    await firstReview()
    mention('were findings fixed?')
    replyText = 'F2 is addressed here, so I withdraw it. The null check is still missing.'
    await run()
    const a = botComments()[0].content
    expect(a).not.toMatch(/withdr/i)
    expect(a).toContain('F2 is still open. An open finding closes when a later review confirms a fix, or when you mention me with one plain sentence such as "F2 is intended because …".')
  })

  describe('14: the 500-comment cap', () => {
    const fill = (to: number): void => { for (let i = summaryThread().comments.length + 1; i <= to; i++) fake.addComment(summaryThread().id, `chatter ${i}`) }

    it('a thread at 500 raw comments with comment 500 deleted gets no reply call and no note', async () => {
      await firstReview()
      fill(498)
      mention('why is F1 rated HIGH?')
      fake.addComment(summaryThread().id, 'gone', { deleted: true })
      expect(summaryThread().comments.map(c => c.id).at(-1)).toBe(500)
      await run()
      expect(replyCalls()).toHaveLength(0)
      expect(botComments()).toHaveLength(0)
      expect(record().inline.compact.thread_full).toBe(true)
      expect(fake.writes.filter(w => w.method === 'POST' && /comments$/.test(w.url))).toHaveLength(0)
      expect(warned(/is full \(500 comments\)/)).toBe(1)
    })

    it('a summary-limit note is not posted into a full thread either', async () => {
      cfg.reply.maxComments = 1
      await firstReview()
      mention('first?')
      await run()
      fill(499)
      mention('second?')
      expect(summaryThread().comments.length).toBe(500)
      await run()
      expect(botComments()).toHaveLength(1)
      expect(fake.writes.filter(w => w.method === 'POST' && /comments$/.test(w.url))).toHaveLength(1)
    })

    it('a thread that fills between the load and the writer relist is skipped by the writer', async () => {
      await firstReview()
      mention('why is F1 rated HIGH?')
      onReply = () => fill(500)
      await run()
      expect(replyCalls()).toHaveLength(1)
      expect(botComments()).toHaveLength(0)
      expect(record().inline.answers).toMatchObject({ posted: 0 })
    })
  })

  it('15: a classic reply footer on a child of a marked thread hands the PR to the legacy flow', async () => {
    const quoted = renderReview(object([POOL])) + buildReviewFooter('review-bot', 'claude-sonnet-5-5', 'default', 1, HEAD12, 'abc1234')
    const t = fake.addThread(quoted, { author: { id: HUMAN_ID, displayName: 'Jane Doe' } })
    fake.addComment(t.id, `Earlier answer.\n\n${buildReplyFooter('review-bot', 'claude-sonnet-5-5')}`, { author: fake.bot })
    found = [NULLS]
    await run()
    expect(record().inline).toEqual({ active: false, reason: 'legacy_pr' })
    expect(fake.threads.some(th => th.comments[0].content.startsWith(COMPACT_HEADER))).toBe(false)
  })

  it('16: dropping INLINE_VIEW on a compact PR keeps continuing the compact summary', async () => {
    await firstReview()
    cfg.review.inlineView = ''
    push(F2)
    found = [POOL]
    await run()
    expect(record().inline).toMatchObject({ active: true, view: 'compact', continued: 'view_setting' })
    expect(fake.threads).toHaveLength(1)
    expect(warned(/new PRs use the classic flow, PRs with a compact summary continue in it/)).toBe(1)
  })

  it('17: AGENT_ACCOUNT_ID is lowercased on Azure; another id stops the run', async () => {
    cfg.review.inlineAgentAccountId = BOT_ID.toUpperCase()
    await firstReview()
    expect(record().inline).toMatchObject({ identity: 'api', outcome: 'written' })
    cfg.review.inlineAgentAccountId = OTHER_ID
    const before = writeCount()
    await run()
    expect(record().inline.outcome).toBe('identity_mismatch')
    expect(writeCount()).toBe(before)
  })

  describe('identity lookup failure', () => {
    it('without AGENT_ACCOUNT_ID stops as identity_unavailable and posts nothing', async () => {
      fake.connectionStatus = 500
      found = [POOL]
      await run()
      expect(record().inline.outcome).toBe('identity_unavailable')
      expect(fake.writes).toHaveLength(0)
    })

    it('does not create a second summary beside an existing one', async () => {
      await firstReview()
      fake.connectionStatus = 500
      push(F2)
      await run()
      expect(fake.threads).toHaveLength(1)
      expect(fake.writes).toHaveLength(2)
    })

    it('still works with the configured id', async () => {
      cfg.review.inlineAgentAccountId = BOT_ID
      fake.connectionStatus = 500
      await firstReview()
      expect(record().inline).toMatchObject({ identity: 'setting', outcome: 'written' })
      expect(fake.threads).toHaveLength(1)
    })
  })

  it('18: a dry run prints whether each reply mentions the agent', async () => {
    await firstReview()
    mention('F3 is by design.')
    plainReply('no mention here')
    logSpy.mockClear()
    await run('off', true)
    const out = logSpy.mock.calls.map(c => c.join(' ')).join('\n')
    expect(out).toContain('Mention check: comment 2 mentions the agent: yes')
    expect(out).toContain('Mention check: comment 3 mentions the agent: no')
  })

  it('18b: a real replies-only run logs the identity, one count line and the newest verdict', async () => {
    await firstReview()
    const foreign = '9bab3fd2-1111-4222-8333-444455556666'
    fake.addComment(summaryThread().id, '@<Review Bot> F3 is fixed!')
    mention('F3 is by design.')
    const other = fake.addComment(summaryThread().id, `@<${foreign}> F3 is fixed!`).id
    plainReply('no mention here')
    infoSpy.mockClear()
    await run()
    expect(record().inline.outcome).not.toBe('written')
    const out = infoSpy.mock.calls.map(c => c.join(' ')).filter(l => l.includes('Mention'))
    expect(out).toHaveLength(3)
    expect(out[0]).toBe('  Mention identity: agent ids [9f2c…0000], names ["review bot"] from connectionData; summary posted by 9f2c…0000')
    expect(out[1]).toBe('  Mention check: 3 unanswered comment(s) with a mention, 2 addressed to the agent')
    expect(out[2]).toBe(`  Mention check [summary thread ${summaryThread().id}:1] comment ${other} by ${HUMAN_ID.slice(0, 4)}…${HUMAN_ID.slice(-4)}: tokens [@<9bab…6666>] -> no match (id 9bab…6666 is not an agent id)`)
    expect(out.join('\n')).not.toContain(foreign)
    expect(out.join('\n')).not.toContain(BOT_ID)
  })

  it('18c: a comment that only names the agent, with no id anywhere, is answered and covered', async () => {
    await firstReview()
    const named = fake.addComment(summaryThread().id, '@<Review Bot> F1 is fixed?').id
    infoSpy.mockClear()
    await run()
    const answers = botComments().filter(c => parseAnswerMarker(c.content)?.target === 'summary')
    expect(answers).toHaveLength(1)
    expect(parseAnswerMarker(answers[0].content)?.through).toBe(String(named))
    const out = infoSpy.mock.calls.map(c => c.join(' ')).filter(l => l.includes('Mention'))
    expect(out).toHaveLength(3)
    expect(out[1]).toBe('  Mention check: 1 unanswered comment(s) with a mention, 1 addressed to the agent')
    expect(out[2]).toContain(`comment ${named} by `)
    expect(out[2]).toContain('tokens [@<Review Bot>] -> match: name "review bot"')
  })

  describe('18d: a bot whose connectionData name is an email but whose comments carry a display name', () => {
    it.each(['@<CodeRabbit> F3 is fixed!', '@<coderabbit> F3 is fixed!'])('answers %s by name', async text => {
      fake.bot = { id: BOT_ID, displayName: 'CodeRabbit' }
      fake.connectionName = 'codebot@example.com'
      await firstReview()
      const named = fake.addComment(summaryThread().id, text).id
      infoSpy.mockClear()
      await run()
      const answers = botComments().filter(c => parseAnswerMarker(c.content)?.target === 'summary')
      expect(answers).toHaveLength(1)
      expect(parseAnswerMarker(answers[0].content)?.through).toBe(String(named))
      const out = infoSpy.mock.calls.map(c => c.join(' ')).filter(l => l.includes('Mention'))
      expect(out[2]).toContain('-> match: name "coderabbit"')
    })
  })

  it('19: a summary recreated after an answer posted in the same run restarts seen at 0', async () => {
    await firstReview()
    for (let i = 0; i < 5; i++) plainReply(`chatter ${i}`)
    mention('F3 is by design.')
    ignoreF3()
    const old = summaryThread()
    fake.failWrite = (_n, method) => {
      if (method !== 'PATCH' || !fake.threads.includes(old)) return undefined
      fake.threads.splice(fake.threads.indexOf(old), 1)
      return httpError(404)
    }
    await run()
    fake.failWrite = undefined
    expect(old.comments.at(-1)!.id).toBe(8)
    expect(summaryThread().id).toBe(2)
    expect(parseCompactBody(body()).ledger.seen).toBe(0)
    expect(rowOf('F3').status).toBe('ignored')
    mention('F2 is by design.')
    decisions = [{ id: 'F2', action: 'ignore', quote: 'F2 is by design.' }]
    await run()
    expect(rowOf('F2').status).toBe('ignored')
    expect(parseCompactBody(body()).ledger.seen).toBe(3)
  })

  it('20: a merge-only push is narrowed with the target-merge check and refreshes without a review', async () => {
    const base = lines('line')
    const m0 = sha(11), f1 = sha(12), m1 = sha(13), f2 = sha(14)
    fake = new FakeAzure({ lastMergeSourceCommit: f1, lastMergeTargetCommit: m0 })
    fake.add(m0, [], { 'src/a.ts': base, 'src/c.ts': base })
    fake.add(f1, [m0], { 'src/a.ts': lines('line', [5, 'changed']), 'src/c.ts': base })
    fake.add(m1, [m0], { 'src/a.ts': base, 'src/c.ts': lines('main-c') })
    fake.add(f2, [f1, m1], { 'src/a.ts': lines('line', [5, 'changed']), 'src/c.ts': lines('main-c') })
    clientMock.get.mockImplementation(fake.get)
    clientMock.post.mockImplementation(fake.post)
    clientMock.patch.mockImplementation(fake.patch)
    cfg.review.targetMergeCheck = true
    newAdapter(true)
    found = [{ severity: 'HIGH', title: 'Changed line is wrong', file: 'src/a.ts', lines: '6', body: 'It is wrong.' }]
    await run()
    completeStructured.mockClear()
    fake.pr.lastMergeSourceCommit = f2
    fake.pr.lastMergeTargetCommit = m1
    await run()
    expect(completeStructured).not.toHaveBeenCalled()
    expect(verifyAny(body(), BOT_ID)?.state.commits).toEqual([f1.slice(0, 12), f2.slice(0, 12)])
    expect(body()).toContain(' · target branch merged in · not re-reviewed')
    expect(rowOf('F1').status).toBe('open')
  })

  describe('21: classic REPLY_MODE=mention on Azure', () => {
    const classic = async (): Promise<void> => {
      cfg.review.inlineReviews = false
      cfg.reply.mode = 'mention'
      found = [POOL]
      await run()
      completeStructured.mockClear()
      complete.mockClear()
    }
    const replies = (): number => fake.writes.filter(w => w.method === 'POST' && /comments$/.test(w.url)).length

    it('answers a reply with the bot mention and not one without', async () => {
      await classic()
      fake.addComment(1, `@<${BOT_ID.toUpperCase()}> why is this a problem?`)
      await run()
      expect(replies()).toBe(1)
      fake.addComment(1, 'a plain remark')
      await run()
      expect(replies()).toBe(1)
    })

    it('logs the identity once, one count line and the newest verdict', async () => {
      await classic()
      fake.addComment(1, `@<${BOT_ID.toUpperCase()}> why is this a problem?`)
      fake.addComment(1, '@<9bab3fd2-1111-4222-8333-444455556666> and @someone else')
      infoSpy.mockClear()
      await run()
      const out = infoSpy.mock.calls.map(c => c.join(' ')).filter(l => l.includes('Mention')).join('\n')
      expect(out.match(/Mention identity: /g)).toHaveLength(1)
      expect(out).toContain('agent ids [9f2c…0000]')
      expect(out).toContain('Mention check: 2 unanswered comment(s) with a mention, 1 addressed to the agent')
      expect(out.match(/Mention check \[/g)).toHaveLength(1)
      expect(out).toContain('tokens [@<9bab…6666>, +1 other mentions] -> no match (id 9bab…6666 is not an agent id; 1 @-word is not an agent name)')
      expect(out).not.toContain('9bab3fd2')
    })

    it('reads the older HTML mention form', async () => {
      await classic()
      fake.addComment(1, `<a href="#" data-vss-mention="version:2.0,${BOT_ID}">@Review Bot</a> why?`)
      await run()
      expect(replies()).toBe(1)
    })

    it('warns once and answers nothing when no footer author and no AGENT_ACCOUNT_ID give an identity', async () => {
      await classic()
      fake.threads[0].comments[0].author = { id: '', displayName: '' }
      fake.addComment(1, `@<${BOT_ID}> why?`)
      await run()
      expect(replies()).toBe(0)
      expect(warned(/agent identity is unknown/)).toBe(1)
    })

    it('falls back to AGENT_ACCOUNT_ID when the footer comment has no author id', async () => {
      await classic()
      newAdapter(false, BOT_ID.toUpperCase())
      fake.threads[0].comments[0].author = { id: '', displayName: '' }
      fake.addComment(1, `@<${BOT_ID}> why?`)
      await run()
      expect(replies()).toBe(1)
    })
  })

  describe('22: REPLY_MODE=off', () => {
    it('answers nothing and shows no help line', async () => {
      cfg.reply.mode = 'off'
      await firstReview()
      expect(body()).not.toContain('@mention this bot')
      mention('why is F1 rated HIGH?')
      await run()
      expect(botComments()).toHaveLength(0)
      expect(replyCalls()).toHaveLength(0)
    })

    it('switching from mention to off refreshes the summary once', async () => {
      await firstReview()
      expect(body()).toContain('@mention this bot')
      cfg.reply.mode = 'off'
      const before = fake.writes.length
      await run()
      expect(fake.writes.length).toBe(before + 1)
      expect(body()).not.toContain('@mention this bot')
      await run()
      expect(fake.writes.length).toBe(before + 1)
    })
  })

  it('23: a threads-view summary on the PR goes to the legacy flow with its own reason', async () => {
    const threadsSummary = withState(`${SUMMARY_HEADER}\n\nBody.`, { n: 1, commits: [HEAD12] }, BOT_ID)
    fake.addThread(threadsSummary, { author: fake.bot })
    found = [NULLS]
    await run()
    expect(record().inline).toEqual({ active: false, reason: 'threads_unsupported' })
  })

  it('24: a v1 summary is rewritten as v2 with the details wrapper on a same-head run, once', async () => {
    const rows: Finding[] = [
      { id: 'F1', k: 1, severity: 'HIGH', found: 1, status: 'open', title: 'Pool leaks connections', file: 'src/one.ts', lines: '5', base: HEAD12, body: 'Connections are never released.' },
      { id: 'F2', k: 2, severity: 'LOW', found: 1, status: 'fixed', closed: 1, title: 'Old finding', file: 'src/two.ts', lines: '9', base: HEAD12, evidence: 'x = 1' },
    ]
    fake.addThread(v1Summary(rows, { n: 1, commits: [HEAD12] }, BOT_ID, { help: helpLine('mention'), ids: 5, seen: 12, history: [`- Review 1 · ${HEAD12} · 2 new · 1 open`] }), { author: fake.bot })
    await run()
    expect(record().inline.compact).toMatchObject({ refreshed: true, migrated: 'v1' })
    const parsed = parseCompactBody(body())
    expect(parsed.version).toBe(2)
    expect(parsed.findings.map(f => [f.id, f.status, f.base])).toEqual([['F1', 'open', HEAD12], ['F2', 'fixed', HEAD12]])
    expect(parsed.ledger).toEqual({ ids: 5, seen: 12, dropped: 0 })
    expect(body()).toContain('<details><summary>Review history</summary>')
    expect(body().trimEnd().split('\n').pop()).toMatch(/^\[\/\/\]: # \(inline-state v2 /)
    const before = fake.writes.length
    await run()
    expect(fake.writes.length).toBe(before)
  })

  it('25: the HTML anchor form of a mention is stripped so the quoted sentence still matches', async () => {
    await firstReview()
    fake.addComment(summaryThread().id, `<a href="#" data-vss-mention="version:2.0,${fake.bot.id}">@Review Bot</a> F3 is by design.`)
    ignoreF3()
    await run()
    expect(record().inline.compact.decisions).toEqual([expect.objectContaining({ id: 'F3', accepted: true })])
    expect(rowOf('F3')).toMatchObject({ status: 'ignored', reason: 'F3 is by design.' })
  })

  it('26: a GUID segment that reads as another finding id does not block a title match', async () => {
    fake.bot.id = '9f2c41d0-f312-4000-8000-000000000000'
    await firstReview()
    mention('the timeout magic number is by design.', fake.bot.id.toUpperCase())
    decisions = [{ id: 'F3', action: 'ignore', quote: 'the timeout magic number is by design.', by: 'title' }]
    await run()
    expect(record().inline.compact.decisions).toEqual([expect.objectContaining({ id: 'F3', accepted: true })])
  })

  it('27: a thread that fills before the writer relist gets no limit note', async () => {
    cfg.reply.maxComments = 1
    await firstReview()
    mention('first?')
    await run()
    mention('second?')
    let lists = 0
    fake.onGet = url => {
      if (!url.endsWith('/threads') || ++lists !== 2) return
      for (let i = summaryThread().comments.length + 1; i <= 500; i++) fake.addComment(summaryThread().id, `c${i}`)
    }
    const before = fake.writes.length
    await run()
    expect(lists).toBeGreaterThanOrEqual(2)
    expect(fake.writes.length).toBe(before)
  })

  it('28: a deleted summary root (the thread stays) is recreated and an answer posted the same run does not raise seen', async () => {
    await firstReview()
    for (let i = 0; i < 5; i++) plainReply(`chatter ${i}`)
    mention('F3 is by design.')
    ignoreF3()
    const old = summaryThread()
    fake.failWrite = (_n, method) => {
      if (method !== 'PATCH' || old.comments[0].isDeleted) return undefined
      fake.deleteRoot(old)
      return httpError(404)
    }
    await run()
    fake.failWrite = undefined
    expect(fake.threads).toContain(old)
    expect(old.comments.at(-1)!.id).toBe(8)
    expect(summaryThread()).not.toBe(old)
    expect(parseCompactBody(body()).ledger.seen).toBe(0)
    expect(rowOf('F3').status).toBe('ignored')
    mention('F2 is by design.')
    decisions = [{ id: 'F2', action: 'ignore', quote: 'F2 is by design.' }]
    await run()
    expect(rowOf('F2').status).toBe('ignored')
  })

  describe('an Active summary from an older version', () => {
    const makeActive = (): void => { summaryThread().status = 'active' }
    const statusPatches = (): number => fake.writes.filter(w => w.method === 'PATCH' && /threads\/\d+$/.test(w.url)).length

    it('a reply-only run patches it once, without editing the summary', async () => {
      await firstReview()
      makeActive()
      const before = body()
      mention('Which finding matters most?')
      await run()
      expect(summaryThread().status).toBeUndefined()
      expect(statusPatches()).toBe(1)
      expect(body()).toBe(before)
    })

    it('a no-call dedup run patches it', async () => {
      await firstReview()
      makeActive()
      await run()
      expect(completeStructured).not.toHaveBeenCalled()
      expect(summaryThread().status).toBeUndefined()
      expect(statusPatches()).toBe(1)
    })

    it('a dry run leaves it Active', async () => {
      await firstReview()
      makeActive()
      await run('off', true)
      expect(summaryThread().status).toBe('active')
      expect(statusPatches()).toBe(0)
    })

    it('a run with a content edit still patches the status once', async () => {
      await firstReview()
      makeActive()
      push(F2)
      await run()
      expect(summaryThread().status).toBeUndefined()
      expect(statusPatches()).toBe(1)
    })

    it('a summary by a previous id is never patched, and its inheritor starts non-blocking', async () => {
      const OLD_ID = '66666666-6666-4666-8666-666666666666'
      const NEW_ID = '77777777-7777-4777-8777-777777777777'
      fake.bot = { id: OLD_ID, displayName: 'Old Bot' }
      await firstReview()
      const old = summaryThread()
      old.status = 'active'
      fake.bot = { id: NEW_ID, displayName: 'Review Bot' }
      Object.assign(cfg.review, { inlineReviews: false, inlineAgentAccountId: `${NEW_ID},${OLD_ID}` })
      push(F2)
      found = [POOL]
      await run()
      expect(old.status).toBe('active')
      expect(statusPatches()).toBe(0)
      expect(fake.threads.filter(t => t !== old && t.comments[0].content.startsWith(COMPACT_HEADER))[0].status).toBeUndefined()
    })

    it('a summary-shaped thread by someone else is never patched', async () => {
      await firstReview()
      const copy = fake.addThread(body(), { author: { id: HUMAN_ID, displayName: 'Jane Doe' } })
      await run()
      expect(copy.status).toBe('active')
      expect(statusPatches()).toBe(0)
    })

    it('a recreated summary is non-blocking', async () => {
      await firstReview()
      makeActive()
      const old = summaryThread()
      push(F2)
      fake.failWrite = (_n, method, url) => {
        if (method !== 'PATCH' || !url.endsWith('/comments/1') || old.comments[0].isDeleted) return undefined
        fake.deleteRoot(old)
        return httpError(404)
      }
      await run()
      fake.failWrite = undefined
      expect(summaryThread()).not.toBe(old)
      expect(summaryThread().status).toBeUndefined()
    })

    it('a failed status patch still lets the run write and warns', async () => {
      await firstReview()
      makeActive()
      push(F2)
      fake.failWrite = (_n, method, url) => (method === 'PATCH' && /threads\/\d+$/.test(url) ? httpError(403) : undefined)
      await run()
      fake.failWrite = undefined
      expect(record().inline.outcome).toBe('written')
      expect(summaryThread().status).toBe('active')
      expect(verifyAny(body(), BOT_ID)?.state.n).toBe(2)
      expect(warned(/could not be made non-blocking/)).toBe(1)
    })

    it('leaves a human-closed summary closed', async () => {
      await firstReview()
      summaryThread().status = 'closed'
      await run()
      expect(summaryThread().status).toBe('closed')
      expect(statusPatches()).toBe(0)
    })
  })

  it('24: the REST calls use the thread-scoped Azure shapes', async () => {
    await firstReview()
    mention('F3 is by design.')
    ignoreF3()
    await run()
    expect(fake.rest.filter(r => r.startsWith('GET /_apis/connectionData'))).toHaveLength(2)
    expect(fake.writes.map(w => `${w.method} ${w.url.replace(/^.*pullRequests\/7/, '')}`)).toEqual(['POST /threads', 'PATCH /threads/1/comments/1', 'POST /threads/1/comments', 'PATCH /threads/1/comments/1'])
    expect(fake.writes[2].data).toMatchObject({ parentCommentId: 1, commentType: 1 })
    expect(fake.threads[0].status).toBeUndefined()
  })
})

describe('cap, parking and trims on Azure DevOps', () => {
  const many = (n: number, severity: F['severity'], from = 0): F[] =>
    Array.from({ length: n }, (_, i): F => ({ severity, title: `Distinct filler problem number ${from + i} here`, file: 'src/one.ts', lines: String(10 + from + i), body: `Filler body ${from + i}.` }))
  const blockIds = (): string[] => (body().match(/^#### (F\d+)/gm) ?? []).map(l => l.slice(5))

  it('29: 22 findings show 20, count 2, and keep the hidden line outside the details', async () => {
    found = many(22, 'MEDIUM')
    await run()
    expect(blockIds()).toHaveLength(20)
    expect(body()).toContain('2 more findings will be re-reported once these are addressed.')
    expect(body().indexOf('2 more findings')).toBeLessThan(body().indexOf('<details>'))
    expect(body()).toContain('- Review 1 · ')
    expect(body()).toContain(' · 20 new · 20 open · 2 found but not tracked')
    expect(record().inline.compact).toMatchObject({ new: 20, unlisted: 2, ledger_full: true, untracked_run: 2, cap: { limit: 20, shown: 20, parked: [], untracked: 2 } })
    expect(parseCompactBody(body()).ledger.ids).toBe(20)
    expect(verifyAny(body(), BOT_ID)?.version).toBe(2)
  })

  it('30: a new HIGH parks the lowest row inside the details, and a mention that closes a row promotes it', async () => {
    found = many(20, 'MEDIUM')
    await run()
    push(F2)
    found = [{ severity: 'HIGH', title: 'Token logged in plain text', file: 'src/three.ts', lines: '15', body: 'The bearer token reaches the log.' }]
    await run()
    expect(blockIds()[0]).toBe('F21')
    expect(blockIds()).not.toContain('F20')
    expect(body()).toMatch(/<details>[\s\S]*\*\*Not listed \(limit 20\)\*\*\n\n- F20 · MEDIUM – [^\n]* · not listed \(limit 20\)[\s\S]*<\/details>/)
    expect(rowOf('F20')).toMatchObject({ status: 'open', body: 'Filler body 19.' })
    expect(record().inline.compact.cap).toEqual({ limit: 20, shown: 20, parked: ['F20'], untracked: 0 })
    mention('F1 is by design.')
    decisions = [{ id: 'F1', action: 'ignore', quote: 'F1 is by design.' }]
    await run()
    expect(blockIds()).toContain('F20')
    expect(body()).toContain('  Filler body 19.')
    expect(body()).not.toContain('more finding')
    expect(record().inline.compact.cap).toMatchObject({ shown: 20, parked: [] })
  })

  it('31: a fresh finding beyond the cap gets no id and a delta run replaces the count', async () => {
    found = many(20, 'MEDIUM')
    await run()
    push(F2)
    found = [{ severity: 'MEDIUM', title: 'Unrelated race in the token refresh', file: 'src/three.ts', lines: '15', body: 'Two refreshes interleave.' }]
    await run()
    expect(rows().map(f => f.id)).not.toContain('F21')
    expect(body()).toContain('1 more finding will be re-reported once these are addressed.')
    expect(record().inline.compact).toMatchObject({ unlisted: 1, ledger_full: true, untracked_run: 1, cap: { untracked: 1 } })
    push(F3)
    found = [{ severity: 'MEDIUM', title: 'Cache entries are never evicted', file: 'src/two.ts', lines: '30', body: 'Memory grows without bound.' }]
    await run()
    expect(body()).toContain('1 more finding will be re-reported once these are addressed.')
  })

  it('32: a v1 summary with 25 open rows is rewritten with 20 shown and 5 parked on a same-head run', async () => {
    const rows25 = Array.from({ length: 25 }, (_, i): Finding => ({ id: `F${i + 1}`, k: i + 1, severity: 'LOW', found: 1, status: 'open', title: `Old problem number ${i}`, file: 'src/one.ts', lines: '5', base: HEAD12, body: `Old body ${i}.` }))
    fake.addThread(v1Summary(rows25, { n: 1, commits: [HEAD12] }, BOT_ID, { help: helpLine('mention'), ids: 25, seen: 0, history: [`- Review 1 · ${HEAD12} · 25 new · 25 open`] }), { author: fake.bot })
    await run()
    expect(blockIds()).toHaveLength(20)
    expect(body()).toContain('5 more findings are listed below and will be shown once these are addressed.')
    expect(rows().map(f => f.id)).toEqual(rows25.map(f => f.id))
    expect(record().inline.compact).toMatchObject({ migrated: 'v1', refreshed: true, cap: { shown: 20, parked: ['F21', 'F22', 'F23', 'F24', 'F25'], untracked: 0 } })
  })

  it('33: an over-long comment is trimmed, records the steps and still verifies', async () => {
    const LONG = `src/${'d'.repeat(1100)}/long.ts`
    BASE[LONG] = lines('long')
    AFTER_FIX[LONG] = lines('long')
    try {
      world()
      found = many(20, 'LOW').map((f, i): F => ({ ...f, file: LONG, lines: String(10 + i), body: `Lead sentence ${i}. ${'x'.repeat(470)}` }))
      await run()
    } finally {
      delete BASE[LONG]
      delete AFTER_FIX[LONG]
    }
    expect(body().length).toBeLessThanOrEqual(32_000)
    expect(verifyAny(body(), BOT_ID)?.version).toBe(2)
    expect(record().inline.compact.trim.steps).toEqual([7])
    expect(rows()).toHaveLength(20)
    expect(rows().some(f => f.body === 'Lead sentence 19.')).toBe(true)
  })
})

describe('no mixing of review types (Azure DevOps)', () => {
  const OLD_ID = '66666666-6666-4666-8666-666666666666'
  const NEW_ID = '77777777-7777-4777-8777-777777777777'
  const getLines = (): string[] => fake.rest.filter(r => r.startsWith('GET'))
  const threadGets = (): number => getLines().filter(r => /\/threads$/.test(r)).length
  const flagOff = (setting = ''): void => { Object.assign(cfg.review, { inlineReviews: false, inlineAgentAccountId: setting }) }
  const classicThreads = (): FakeThread[] => fake.threads.filter(t => t.comments[0].content.includes('Reviewed by review-bot'))

  it('N1: a flag-off run continues the compact summary and records why', async () => {
    await firstReview()
    const id = summaryThread().id
    flagOff()
    push(F2)
    found = [POOL]
    await run()
    expect(record().inline).toMatchObject({ active: true, view: 'compact', continued: 'flag_off', summary_check: 'valid' })
    expect(summaryThread().id).toBe(id)
    expect(fake.threads).toHaveLength(1)
    expect(verifyAny(body(), BOT_ID)?.state.n).toBe(2)
    expect(logSpy.mock.calls.some(c => /Continuing the compact view from the agent's summary \(ENABLE_INLINE_REVIEWS is off\)/.test(String(c[0])))).toBe(true)
  })

  it('N2: flag off with no identity skips and posts nothing', async () => {
    await firstReview()
    flagOff()
    fake.connectionStatus = 500
    push(F2)
    const before = writeCount()
    await run()
    expect(record().action).toBe('SKIP')
    expect(record().inline).toMatchObject({ outcome: 'identity_unavailable', continued: 'flag_off' })
    expect(writeCount()).toBe(before)
    expect(logSpy.mock.calls.some(c => /Skipping: this PR has a compact summary, but the agent identity is unavailable/.test(String(c[0])))).toBe(true)
  })

  it('N3: a compact summary copied by a human is ignored and the classic review is posted', async () => {
    await firstReview()
    const copy = body()
    fake.threads.length = 0
    fake.addThread(copy, { author: { id: HUMAN_ID, displayName: 'Jane Doe' } })
    flagOff()
    push(F2)
    found = [POOL]
    await run()
    expect(record().inline).toEqual({ active: false, reason: 'untrusted_summary' })
    expect(classicThreads()).toHaveLength(1)
    expect(fake.threads[0].comments[0].content).toBe(copy)
    expect(logSpy.mock.calls.some(c => /Ignoring a summary-shaped comment by Jane Doe: not the agent/.test(String(c[0])))).toBe(true)
  })

  it('N4: a threads-view summary by the agent is not a candidate on a compact-only adapter', async () => {
    fake.addThread(withState(`${SUMMARY_HEADER}\n\nBody.`, { n: 1, commits: [HEAD12] }, BOT_ID), { author: fake.bot })
    flagOff()
    found = [NULLS]
    await run()
    expect('inline' in record()).toBe(false)
    expect(classicThreads()).toHaveLength(1)
  })

  it('N5: a summary by a previous id is trusted and inherited into a new summary, never edited', async () => {
    fake.bot = { id: OLD_ID, displayName: 'Old Bot' }
    await firstReview()
    const old = summaryThread()
    const oldBody = body()
    fake.bot = { id: NEW_ID, displayName: 'Review Bot' }
    flagOff(`${NEW_ID},${OLD_ID}`)
    push(F2)
    found = [POOL]
    await run()
    expect(record().inline).toMatchObject({ active: true, continued: 'flag_off', inherited: true, outcome: 'written', untrusted_markers: 0 })
    expect(old.comments[0].content).toBe(oldBody)
    const next = fake.threads.filter(t => t !== old && t.comments[0].content.startsWith(COMPACT_HEADER))
    expect(next).toHaveLength(1)
    expect(next[0].comments[0].author.id).toBe(NEW_ID)
    expect(verifyAny(next[0].comments[0].content, NEW_ID)?.state.n).toBe(2)
    expect(rows().map(f => f.id).sort()).toEqual(['F1', 'F2', 'F3'].sort())
    expect(classicThreads()).toHaveLength(0)
  })

  it('N6: a list with one id, with spaces and a trailing comma, behaves like the single id', async () => {
    cfg.review.inlineAgentAccountId = ` ${BOT_ID.toUpperCase()} ,`
    await firstReview()
    expect(record().inline).toMatchObject({ identity: 'api', outcome: 'written' })
    push(F2)
    found = [POOL]
    await run()
    expect(record().inline).toMatchObject({ outcome: 'written', summary_check: 'valid' })
    expect(fake.threads).toHaveLength(1)
  })

  it('N7: a compact summary beside an older classic review by the agent continues inline, flag off or on', async () => {
    // Authored by a human first so the flag-on first review writes a summary; the agent takes it over afterwards, as if the classic review came first.
    const classic = fake.addThread(renderReview(object([POOL])) + buildReviewFooter('review-bot', 'claude-sonnet-5-5', 'default', 1, sha(9).slice(0, 12), 'abc1234'), { author: { id: HUMAN_ID, displayName: 'Jane Doe' } })
    await firstReview()
    classic.comments[0].author = fake.bot
    expect(classicThreads()).toHaveLength(1)
    expect(classic.id).toBeLessThan(summaryThread().id)
    for (const off of [true, false]) {
      if (off) flagOff()
      else Object.assign(cfg.review, { inlineReviews: true })
      push(off ? F2 : F3)
      found = [POOL]
      await run()
      expect(record().inline).toMatchObject({ active: true, outcome: 'written' })
      expect(classicThreads()).toHaveLength(1)
    }
  })

  it('N8: a flag-off continued run asks for one more thread listing than the flag-on run and nothing else', async () => {
    await firstReview()
    push(F2)
    found = [POOL]
    fake.rest.length = 0
    await run()
    const on = { threads: threadGets(), identity: getLines().filter(r => /connectionData/.test(r)).length, all: getLines().length }
    world()
    await firstReview()
    flagOff()
    push(F2)
    fake.rest.length = 0
    await run()
    expect({ threads: threadGets(), identity: getLines().filter(r => /connectionData/.test(r)).length, all: getLines().length }).toEqual({ threads: on.threads + 1, identity: on.identity, all: on.all + 1 })
  })

  it('N9: a classic run on a PR with no inline artifacts adds no request for the probe', async () => {
    flagOff()
    found = [POOL]
    fake.rest.length = 0
    await run()
    expect('inline' in record()).toBe(false)
    expect(getLines().some(r => /connectionData/.test(r))).toBe(false)
    const listed = vi.spyOn(adapter, 'getPreviousReviewComments')
    const replies = vi.spyOn(adapter, 'getRepliesToReviewComments')
    fake.rest.length = 0
    push(F2)
    await run()
    expect(threadGets()).toBe(listed.mock.calls.length + replies.mock.calls.length)
  })

  it('N10: the continued run prices the reply at the reply model and keeps the inline record', async () => {
    await firstReview()
    flagOff()
    mention('why is F1 a problem?')
    await run()
    expect(record().inline).toMatchObject({ active: true, continued: 'flag_off', answers: { summary: 1 } })
    expect(record().inline.reply_usage).toMatchObject({ model: 'claude-haiku-5-5' })
    expect(botComments()).toHaveLength(1)
  })

})

describe('since-found re-check on Azure DevOps', () => {
  it('a swap push is not claimed, a later push in another file is, and F1 closes in review 3', async () => {
    await firstReview()
    push(F2)
    found = []
    claims = [{ id: 'F1', status: 'still_open', evidence: '' }]
    await run()
    push(F3)
    claims = [{ id: 'F1', status: 'fixed', evidence: FIX_LINE }]
    completeStructured.mockClear()
    fake.itemCalls.length = 0
    await run()
    expect(rowOf('F1')).toMatchObject({ status: 'fixed', closed: 3, evidence: FIX_LINE })
    expect(record().inline.compact.fixed_claims).toEqual([{ id: 'F1', accepted: true, reason: 'ok', window: 'since_found', widen: { status: 'ok', found: HEAD12, delta_reason: 'g2' } }])
    expect(record().inline.compact.fixed_widen).toEqual({ eligible: 1, tried: 1, gate_ok: 1, confirmed: 1, capped: 0 })
    expect(fake.itemCalls.filter(c => c.path === 'src/one.ts').map(c => c.version)).toEqual(expect.arrayContaining([F1, F3]))
    expect(completeStructured.mock.calls.filter(c => String(c[1]).includes('Changes since the finding was raised'))).toHaveLength(1)
  })
})
