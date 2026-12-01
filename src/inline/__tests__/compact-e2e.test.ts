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
import { ContentFilterError } from '../../llm/shared.js'
import { loadPrompt } from '../../prompt/loader.js'
import { fetchContext } from '../../context/fetcher.js'
import type { ReviewObject } from '../../review/formatter.js'
import { COMPACT_HEADER, parseCompactBody } from '../compact-rows.js'
import { parseAnswerMarker, SUMMARY_HEADER, LEGACY_HEADER_LINE, LEGACY_HEADER_TAG } from '../markers.js'
import { verify, withState } from '../state.js'
import { makeFake, httpErr, ME, HEAD, HEAD12, type Fake } from './fake-bitbucket.js'
import { REVIEW_OUTPUT_SCHEMA, JUDGE_OUTPUT_SCHEMA, BREADTH_OUTPUT_SCHEMA, reviewOutputSchema, judgeOutputSchema } from '../../review/client.js'
import { selectInlineEngine } from '../engine.js'
import { PARTIAL_FILTER_LINE } from '../../review/content-filter.js'
import { readFileSync } from 'fs'

const HEAD_B = 'b'.repeat(12) + '0'.repeat(28)
const B12 = HEAD_B.slice(0, 12)
const HEAD_C = 'c'.repeat(12) + '0'.repeat(28)
const C12 = HEAD_C.slice(0, 12)

const bulk = (path: string, n: number): string => [
  `diff --git a/${path} b/${path}`, 'new file mode 100644', 'index 0000000..1111111', '--- /dev/null', `+++ b/${path}`, `@@ -0,0 +1,${n} @@`,
  ...Array.from({ length: n }, (_, i) => `+export const ${path.replace(/\W/g, '_')}_${i} = ${i}`), '',
].join('\n')
const PATHS = ['src/one.ts', 'src/two.ts', 'src/three.ts']
const DIFF = PATHS.map(p => bulk(p, 40)).join('')
const FILES = PATHS.map(path => ({ path, status: 'added' }))
const FIX_LINE = 'const pool = createPool({ max: 5 })'
const delta = (path: string, line: number, added: string): string => ['diff --git a/' + path + ' b/' + path, 'index 1111111..2222222 100644', '--- a/' + path, '+++ b/' + path, `@@ -${line},1 +${line},1 @@`, '-old', `+${added}`, ''].join('\n')

type F = ReviewObject['findings'][number]
const POOL: F = { severity: 'HIGH', title: 'Pool leaks connections', file: 'src/one.ts', lines: '5', body: 'Connections are never released.' }
const NULLS: F = { severity: 'MEDIUM', title: 'Missing null check on user', file: 'src/two.ts', lines: '10', body: 'The user can be null here.' }
const TIMEOUT: F = { severity: 'LOW', title: 'Timeout is a magic number', file: 'src/two.ts', lines: '20', body: '30000 is repeated in two places.' }
const RACE: F = { severity: 'HIGH', title: 'Race in token refresh', file: 'src/three.ts', lines: '15', body: 'Two refreshes can interleave.' }

const plain = { input_tokens: 100, output_tokens: 50 }
const object = (findings: F[]): ReviewObject => ({ summary: 'A change.', findings, behavioral_diff: [], production_risk: [], unresolved_questions: [], delta_stats: { resolved: 0, still_open: stillOpen, new_findings: findings.length } })

let found: F[] = []
let stillOpen = 1
let confirmFail: Error | undefined
let judgeFail: Error | undefined
let confirmUsage: { input_tokens: number; output_tokens: number } = plain
let lensFound: F[] = []
let noChangeReply = false
let claims: Array<{ id: string; status: 'fixed' | 'still_open'; evidence: string }> = []
let verdicts: Record<string, string> = {}
let reply: (schema: any, user: string) => object = () => ({})
let failSummaryReply: Error | undefined

function respond(): void {
  completeStructured.mockImplementation(async (_system: string, user: unknown, schema: any) => {
    const props = schema?.properties ?? {}
    const ids = (): string[] => props.fixed_confirmations.items.properties.id.enum
    const confirmations = () => ({
      fixed_confirmations: ids().flatMap((id: string) => {
        const v = verdicts[id] ?? 'confirmed'
        if (v === 'missing') return []
        if (v === 'dup') return [{ id, verdict: 'confirmed', evidence: 'e' }, { id, verdict: 'not_fixed', evidence: 'e' }]
        return [{ id, verdict: v, evidence: 'e' }]
      }),
    })
    if (props.fixed_confirmations && !props.decisions && !props.summary) {
      if (confirmFail) throw confirmFail
      return { object: confirmations(), usage: confirmUsage }
    }
    if (props.decisions?.items?.properties?.reason_category) {
      if (judgeFail) throw judgeFail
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
      if (failSummaryReply) throw failSummaryReply
      return { object: reply(schema, String(user)), usage: plain }
    }
    if (props.summary) return { object: { ...(noChangeReply ? { summary: '', findings: [], behavioral_diff: [], production_risk: [], unresolved_questions: [], no_change: true } : object(found)), ...(props.prior_status ? { prior_status: claims } : {}) }, usage: plain }
    if ('findings' in props) return { object: { findings: lensFound }, usage: plain }
    throw new Error('unexpected model call')
  })
}

vi.spyOn(console, 'log').mockImplementation(() => {})
vi.spyOn(console, 'warn').mockImplementation(() => {})

let fake: Fake
let last: Record<string, any> | undefined
const run = async (force: 'off' | 'clean' | 're-review' = 'off', dry = false) => { last = (await review(fake.adapter, '7', dry, undefined, force)) as unknown as Record<string, any>; return last }
const record = (): Record<string, any> => last!
const push = (head: string): void => { fake.hooks.head = head }
const summaries = () => fake.comments.filter(c => !c.parentId && !c.inline && c.body.startsWith(COMPACT_HEADER))
const summary = () => summaries()[0]
const rows = () => parseCompactBody(summary().body).findings
const rowOf = (id: string) => rows().find(f => f.id === id)!
const writes = (): number => fake.calls.filter(c => ['root', 'summary', 'reply', 'edit'].includes(c)).length
const mention = (parentId: number, text: string, author = 'dev'): number => fake.add({ parentId, body: `@review-bot ${text}`, authorIds: [author] })
const answers = () => fake.comments.filter(c => c.parentId === summary().id && c.authorIds[0] === ME && parseAnswerMarker(c.body))
const judgeCalls = () => completeStructured.mock.calls.filter(c => c[2]?.properties?.decisions?.items?.properties?.reason_category)
const confirmOnlyCalls = () => completeStructured.mock.calls.filter(c => c[2]?.properties?.fixed_confirmations && !c[2].properties.summary && !c[2].properties.decisions)
const decide = (id: string, quote: string, extra: Record<string, unknown> = {}) => ({ id, action: 'ignore', comment_id: '', quote, matched_by: 'id', ...extra })
const replyWith = (text: string, decisions: Array<ReturnType<typeof decide>>, throughPick: 'last' | 'first' = 'last') => {
  reply = (schema: any) => {
    const pending: string[] = schema.properties.through.enum
    const through = throughPick === 'last' ? pending[pending.length - 1] : pending[0]
    return { through, text, decisions: decisions.map(d => ({ ...d, comment_id: d.comment_id || through })) }
  }
}

// F1 HIGH one.ts:5, F2 MEDIUM two.ts:10, F3 LOW two.ts:20
const firstReview = async (): Promise<void> => { found = [POOL, NULLS, TIMEOUT]; await run(); completeStructured.mockClear() }

const resetWorld = (): void => {
  vi.clearAllMocks()
  completeStructured.mockReset()
  fake = makeFake()
  fake.hooks.diff = DIFF
  fake.hooks.files = FILES
  fake.hooks.commitDiff = () => delta('src/one.ts', 5, FIX_LINE)
  Object.assign(cfg.review, { inlineReviews: true, inlineLowThreads: false, inlineAgentAccountId: '', inlineHide: [], inlineView: 'compact', promptCache: false, secondLook: false, bundledReview: false, effort: '', todoScan: false })
  Object.assign(cfg.reply, { maxComments: 5, maxFindingReplies: 5 })
  Object.assign(cfg.judge, { model: 'claude-haiku-5-5', suggestedFixes: false })
  Object.assign(cfg.lenses, { enabled: false, list: 'rel', sections: '', everyReview: true })
  cfg.anthropic.maxInputTokens = 250000
  Object.assign(cfg.thresholds, { maxChangedFiles: 200, maxChangedLines: 3000 })
  vi.mocked(loadPrompt).mockResolvedValue({ content: 'System prompt here', source: 'repo' } as never)
  vi.mocked(fetchContext).mockResolvedValue([])
  found = []
  claims = []
  stillOpen = 1
  confirmFail = undefined
  judgeFail = undefined
  confirmUsage = plain
  lensFound = []
  noChangeReply = false
  verdicts = {}
  failSummaryReply = undefined
  reply = () => ({})
  respond()
}
beforeEach(resetWorld)

describe('first review', () => {
  it('posts one summary and no thread, with every finding as a row and the ledger above the signed state', async () => {
    await firstReview()
    expect(fake.comments).toHaveLength(1)
    expect(fake.calls.filter(c => c === 'root')).toHaveLength(0)
    const body = summary().body
    expect(body.startsWith(`${COMPACT_HEADER}\n\n*Mention this bot`)).toBe(true)
    expect(body).toContain('- F1 · **HIGH – Pool leaks connections** (`src/one.ts:5@' + HEAD12 + '`) · found in review 1\n  Connections are never released.')
    expect(body).toContain('F3 · **LOW – Timeout is a magic number**')
    expect(body).toContain('- Review 1 · ' + HEAD12 + ' · 3 findings · 3 new · 3 open')
    expect(body).not.toMatch(/Merge Confidence|Inline review by/)
    expect(verify(body, ME)).toEqual({ n: 1, commits: [HEAD12] })
    const lines = body.trimEnd().split('\n')
    expect(lines[lines.length - 3]).toMatch(/^\*inline-ledger v1 \| ids=3\*$/)
    expect(record().inline).toMatchObject({ view: 'compact', outcome: 'written', roots: { posted: 0 }, compact: { new: 3, rows: { open: 3 } } })
  })

  it('a clean PR says No findings and nothing else', async () => {
    await run()
    expect(summary().body).toContain('### Review findings\n\nNo findings.\n\n### Review History\n- Review 1 · ' + HEAD12 + ' · no findings')
    expect(summary().body).not.toContain('Mention this bot')
  })

  it('same head: no write, no model call', async () => {
    await firstReview()
    const before = writes()
    completeStructured.mockClear()
    const r = await run()
    expect(writes()).toBe(before)
    expect(completeStructured).not.toHaveBeenCalled()
    expect(r.action).toBe('DEDUP_SKIP')
  })
})

describe('fixed: reviewer claim, gates and judge', () => {
  const claimF1 = (evidence = FIX_LINE): void => { claims = [{ id: 'F1', status: 'fixed', evidence }, { id: 'F2', status: 'still_open', evidence: '' }] }

  it('closes F1 on reviewer fixed + gates + judge confirmed, keeps F2 open and adds F4', async () => {
    await firstReview()
    push(HEAD_B)
    found = [RACE]
    claimF1()
    await run()
    expect(rowOf('F1')).toMatchObject({ status: 'fixed', closed: 2, evidence: FIX_LINE })
    expect(rowOf('F2').status).toBe('open')
    expect(rowOf('F4')).toMatchObject({ status: 'open', found: 2, title: 'Race in token refresh' })
    const body = summary().body
    expect(body).toContain('**Fixed**\n\n- F1 · **HIGH – Pool leaks connections**')
    expect(body).toContain(' · fixed in review 2\n  Evidence: `' + FIX_LINE + '`')
    expect(body).toContain('- Review 2 · ' + B12 + ' · 1 finding · 1 new · 1 fixed · 3 open')
    expect(record().inline.compact.fixed_claims).toEqual([{ id: 'F1', accepted: true, reason: 'ok' }])
    expect(confirmOnlyCalls()).toHaveLength(0)
  })

  it('judge unsure keeps the row open', async () => {
    await firstReview()
    push(HEAD_B)
    found = [RACE]
    claimF1()
    verdicts = { F1: 'unsure' }
    await run()
    expect(rowOf('F1').status).toBe('open')
    expect(record().inline.compact.fixed_claims).toEqual([{ id: 'F1', accepted: false, reason: 'judge_unsure' }])
  })

  it('a 0-candidate re-review with a claim makes exactly one claims-only call', async () => {
    await firstReview()
    push(HEAD_B)
    found = []
    claimF1()
    await run()
    expect(judgeCalls()).toHaveLength(0)
    expect(confirmOnlyCalls()).toHaveLength(1)
    expect(rowOf('F1').status).toBe('fixed')
    expect(record().inline.compact.fixed_confirm).toMatchObject({ status: 'succeeded', model: 'claude-haiku-5-5' })
  })

  it('no claim, no call', async () => {
    await firstReview()
    push(HEAD_B)
    found = []
    claims = [{ id: 'F1', status: 'still_open', evidence: '' }]
    await run()
    expect(confirmOnlyCalls()).toHaveLength(0)
  })

  it('claims-only failure and refusal close nothing', async () => {
    await firstReview()
    push(HEAD_B)
    found = []
    claimF1()
    completeStructured.mockImplementation(async (_s: string, _u: unknown, schema: any) => {
      if (schema.properties.fixed_confirmations && !schema.properties.summary) throw new ContentFilterError({ signal: 'native_refusal', nativeFinishReason: 'refusal' })
      return { object: { ...object(found), prior_status: claims }, usage: plain }
    })
    await run()
    expect(rowOf('F1').status).toBe('open')
    expect(record().content_filter).toEqual([expect.objectContaining({ stage: 'fixed_confirm' })])
    expect(record().inline.compact.fixed_confirm.status).toBe('refused')
  })

  it('fixed without the file in the delta stays open (G2)', async () => {
    await firstReview()
    push(HEAD_B)
    fake.hooks.commitDiff = () => delta('src/three.ts', 15, FIX_LINE)
    claimF1()
    await run()
    expect(rowOf('F1').status).toBe('open')
    expect(record().inline.compact.fixed_claims).toEqual([{ id: 'F1', accepted: false, reason: 'g2' }])
  })

  it('evidence five lines away stays open (G3)', async () => {
    await firstReview()
    push(HEAD_B)
    fake.hooks.commitDiff = () => delta('src/one.ts', 10, FIX_LINE)
    claimF1()
    await run()
    expect(rowOf('F1').status).toBe('open')
    expect(record().inline.compact.fixed_claims[0].reason).toBe('g3')
  })

  it('the finding re-reported next to a fixed claim stays open (G4)', async () => {
    await firstReview()
    push(HEAD_B)
    found = [POOL]
    claimF1()
    await run()
    expect(rowOf('F1').status).toBe('open')
    expect(record().inline.compact.fixed_claims[0].reason).toBe('g4')
  })

  it('a later re-report of a fixed finding reopens it and takes the new location', async () => {
    await firstReview()
    push(HEAD_B)
    found = []
    claimF1()
    await run()
    expect(rowOf('F1').status).toBe('fixed')
    push(HEAD_C)
    fake.hooks.commitDiff = () => delta('src/three.ts', 15, 'x')
    claims = []
    found = [{ ...POOL, severity: 'MEDIUM' }]
    await run()
    expect(rowOf('F1')).toMatchObject({ status: 'reopened', severity: 'MEDIUM', closed: 3 })
    expect(summary().body).toContain(' · reopened in review 3')
    expect(rows().filter(f => f.title === 'Pool leaks connections')).toHaveLength(1)
  })

  it('without a judge model nothing is closed and the claim is logged', async () => {
    cfg.judge.model = ''
    await firstReview()
    push(HEAD_B)
    found = []
    claimF1()
    await run()
    expect(rowOf('F1').status).toBe('open')
    expect(record().inline.compact.fixed_claims).toEqual([{ id: 'F1', accepted: false, reason: 'judge_missing' }])
  })

  it('a deleted file is code removed without any claim', async () => {
    await firstReview()
    push(HEAD_B)
    fake.hooks.commitDiff = () => ['diff --git a/src/one.ts b/src/one.ts', 'deleted file mode 100644', 'index 1111111..0000000', '--- a/src/one.ts', '+++ /dev/null', '@@ -1,2 +0,0 @@', '-a', '-b', ''].join('\n')
    fake.hooks.diff = DIFF.split(/(?=^diff --git )/m).filter(s => !s.includes('src/one.ts')).join('')
    fake.hooks.files = FILES.filter(f => f.path !== 'src/one.ts')
    found = []
    await run()
    expect(rowOf('F1')).toMatchObject({ status: 'removed', closed: 2 })
    expect(summary().body).toContain(' · code removed in review 2')
  })
})

describe('developer decisions in the summary thread', () => {
  const answerBodies = (): string[] => answers().map(a => a.body)

  it('ignore by id: Recorded echo, refresh, ignored row; a rerun writes nothing', async () => {
    await firstReview()
    const q = mention(summary().id, 'F3 stays, by design.')
    replyWith('Understood.', [decide('F3', 'F3 stays, by design.')])
    const r = await run()
    expect(r.action).toBe('REPLY')
    expect(rowOf('F3')).toMatchObject({ status: 'ignored', by: 'dev', closed: 1, reason: 'F3 stays, by design.' })
    const answer = answerBodies()[0]
    expect(answer).toContain('*Recorded: F3 · Timeout is a magic number (`src/two.ts:20`) · ignored by dev · comment ' + q + ' · "F3 stays, by design."*')
    expect(answer).toContain('mention me and say F3 still applies.')
    expect(parseAnswerMarker(answer)).toMatchObject({ target: 'summary', through: String(q) })
    expect(summary().body).toContain('**Ignored by developers**\n\n- F3 · **LOW – Timeout is a magic number**')
    expect(summary().body).toContain('Reason: "F3 stays, by design."')
    expect(verify(summary().body, ME)).toEqual({ n: 1, commits: [HEAD12] })
    expect(record().inline).toMatchObject({ outcome: 'replies_only', summary: 'edited', compact: { refreshed: true, decisions: [{ id: 'F3', accepted: true, reason: 'ok' }] } })
    expect(parseCompactBody(summary().body).ledger.seen).toBe(Number(answers()[0].id))
    const before = writes()
    await run()
    expect(writes()).toBe(before)
  })

  it('no-id ignore matched by the title is corroborated and echoed', async () => {
    await firstReview()
    mention(summary().id, "I'll leave the timeout one, 30000 matches the vendor SLA.")
    replyWith('Noted.', [decide('F3', "I'll leave the timeout one, 30000 matches the vendor SLA.", { matched_by: 'title' })])
    await run()
    expect(rowOf('F3').status).toBe('ignored')
    expect(answerBodies()[0]).toContain('*Recorded: F3 · Timeout is a magic number')
  })

  it('an ambiguous reply records nothing and asks', async () => {
    await firstReview()
    mention(summary().id, "I'll leave the config one.")
    replyWith('Which one do you mean: F1 (Pool leaks connections) or F2 (Missing null check on user)?', [])
    await run()
    expect(rows().every(f => f.status === 'open')).toBe(true)
    expect(answerBodies()[0]).toContain('Which one do you mean')
    expect(answerBodies()[0]).not.toContain('Recorded:')
  })

  it('a wrong-match undo reopens the finding', async () => {
    await firstReview()
    mention(summary().id, 'F3 stays, by design.')
    replyWith('Noted.', [decide('F3', 'F3 stays, by design.')])
    await run()
    mention(summary().id, 'F3 still applies.')
    replyWith('Reopened.', [decide('F3', 'F3 still applies.', { action: 'reopen' })])
    await run()
    expect(rowOf('F3')).toMatchObject({ status: 'reopened', by: 'dev', closed: 1 })
    expect(summary().body).toContain(' · reopened by dev after review 1')
  })

  it('reopens a fixed finding on "F1 is not fixed"', async () => {
    await firstReview()
    push(HEAD_B)
    claims = [{ id: 'F1', status: 'fixed', evidence: FIX_LINE }]
    found = []
    await run()
    expect(rowOf('F1').status).toBe('fixed')
    mention(summary().id, 'F1 is not fixed, it still crashes on an empty file.')
    replyWith('Reopened.', [decide('F1', 'F1 is not fixed, it still crashes on an empty file.', { action: 'reopen' })])
    await run()
    expect(rowOf('F1').status).toBe('reopened')
  })

  it.each([
    ["don't ignore F3", "Please don't ignore F3."],
    ['should we ignore F3?', 'Should we ignore F3?'],
    ['can we ignore F3?', 'Can we ignore F3?'],
    ['maybe ignore F3', 'Maybe ignore F3.'],
  ])('%s is not applied', async (_name, text) => {
    await firstReview()
    mention(summary().id, text)
    replyWith('Noted.', [decide('F3', text)])
    await run()
    expect(rowOf('F3').status).toBe('open')
    expect(answerBodies()[0]).not.toContain('Recorded:')
    expect(record().inline.compact.decisions[0]).toMatchObject({ accepted: false, reason: 'd4' })
  })

  it('a comment naming F5 but mapped to F3 is rejected', async () => {
    await firstReview()
    mention(summary().id, 'F2 stays, by design.')
    replyWith('Noted.', [decide('F3', 'F2 stays, by design.', { matched_by: 'title' })])
    await run()
    expect(rowOf('F3').status).toBe('open')
    expect(record().inline.compact.decisions[0].reason).toBe('d2')
  })

  it('a comment without a mention is not answered and records nothing', async () => {
    await firstReview()
    fake.add({ parentId: summary().id, body: 'F3 stays, by design.', authorIds: ['dev'] })
    await run()
    expect(answers()).toHaveLength(0)
    expect(rowOf('F3').status).toBe('open')
  })

  it('an ignored finding re-reported at the same severity is suppressed; higher gets a new id with was', async () => {
    await firstReview()
    mention(summary().id, 'F3 stays, by design.')
    replyWith('Noted.', [decide('F3', 'F3 stays, by design.')])
    await run()
    push(HEAD_B)
    fake.hooks.commitDiff = () => delta('src/three.ts', 15, 'x')
    found = [TIMEOUT]
    await run()
    expect(rows().filter(f => f.title === 'Timeout is a magic number')).toHaveLength(1)
    push(HEAD_C)
    found = [{ ...TIMEOUT, severity: 'HIGH' }]
    await run()
    expect(rowOf('F4')).toMatchObject({ severity: 'HIGH', was: 'F3', status: 'open' })
    expect(summary().body).toContain(' · was F3 (ignored)')
  })

  it('an answer posted then a failed summary write is re-folded by the next run, rebuilding the Reason', async () => {
    await firstReview()
    mention(summary().id, 'F3 stays, by design.')
    replyWith('Noted.', [decide('F3', 'F3 stays, by design.')])
    fake.hooks.failEdit = () => httpErr(500)
    await run().catch(() => undefined)
    expect(answers()).toHaveLength(1)
    expect(rowOf('F3').status).toBe('open')
    fake.hooks.failEdit = undefined
    push(HEAD_B)
    fake.hooks.commitDiff = () => delta('src/three.ts', 15, 'x')
    found = []
    await run()
    expect(rowOf('F3')).toMatchObject({ status: 'ignored', reason: 'F3 stays, by design.' })
  })

  it('a refresh with the head moved writes nothing, and the push run applies the decision', async () => {
    await firstReview()
    mention(summary().id, 'F3 stays, by design.')
    replyWith('Noted.', [decide('F3', 'F3 stays, by design.')])
    fake.hooks.onCreate = kind => { if (kind === 'reply') push(HEAD_B) }
    await run()
    expect(answers()).toHaveLength(1)
    expect(rowOf('F3').status).toBe('open')
    fake.hooks.onCreate = undefined
    fake.hooks.commitDiff = () => delta('src/three.ts', 15, 'x')
    found = []
    await run()
    expect(rowOf('F3').status).toBe('ignored')
    expect(summary().body).toContain('1 ignored by developers')
  })

  it('the reply budget grows with every completed review', async () => {
    cfg.reply.maxComments = 1
    await firstReview()
    mention(summary().id, 'why?')
    reply = (schema: any) => ({ through: schema.properties.through.enum.at(-1), text: 'because', decisions: [] })
    await run()
    expect(answers()).toHaveLength(1)
    mention(summary().id, 'and why this?')
    await run()
    expect(answers()).toHaveLength(1)
    push(HEAD_B)
    fake.hooks.commitDiff = () => delta('src/three.ts', 15, 'x')
    found = []
    await run()
    await run()
    expect(answers().length).toBeGreaterThanOrEqual(2)
  })
})

describe('writes and views', () => {
  it('a threads PR stays threads whatever the setting says, and a compact PR stays compact when the setting is dropped', async () => {
    await firstReview()
    cfg.review.inlineView = 'threads'
    push(HEAD_B)
    fake.hooks.commitDiff = () => delta('src/three.ts', 15, 'x')
    found = [RACE]
    await run()
    expect(summaries()).toHaveLength(1)
    expect(fake.calls.filter(c => c === 'root')).toHaveLength(0)
    expect(rowOf('F4').title).toBe('Race in token refresh')
  })

  it('ids, ledger and rows survive a failure after the force-invalidation edit', async () => {
    await firstReview()
    fake.hooks.failEdit = n => (n === 3 ? httpErr(500) : undefined)
    await run('re-review').catch(() => undefined)
    fake.hooks.failEdit = undefined
    expect(rows().map(f => f.id)).toEqual(['F1', 'F2', 'F3'])
    expect(parseCompactBody(summary().body).ledger.ids).toBe(3)
    expect(verify(summary().body, ME)).toEqual({ n: 1, commits: [] })
  })

  it('a summary signed by another id of the agent still verifies', async () => {
    fake.hooks.identity = { ids: [ME, 'other-id'], names: ['review-bot'] }
    await firstReview()
    expect(rows()).toHaveLength(3)
    const r = await run()
    expect(r.action).toBe('DEDUP_SKIP')
  })

  it('dry run prints the summary and writes nothing', async () => {
    found = [POOL]
    await run('off', true)
    expect(fake.comments).toHaveLength(0)
  })

  it('a 120-finding PR keeps every id and status across two runs', async () => {
    const many = Array.from({ length: 120 }, (_, i): F => ({ severity: 'LOW', title: `Distinct problem number ${i} here`, file: `src/f${i}.ts`, lines: '3', body: `Body ${i}.` }))
    fake.hooks.files = many.map(f => ({ path: f.file!, status: 'added' }))
    fake.hooks.diff = many.map(f => bulk(f.file!, 10)).join('')
    found = many
    await run()
    expect(rows()).toHaveLength(120)
    push(HEAD_B)
    fake.hooks.commitDiff = () => delta('src/f0.ts', 3, 'x')
    found = []
    await run()
    const after = rows()
    expect(after).toHaveLength(120)
    expect(after.map(f => f.id)).toEqual(many.map((_, i) => `F${i + 1}`))
    expect(summary().body.length).toBeLessThanOrEqual(32_000)
  })

  it('the hard cap: closed entries drop to the short form, ids are not reused and open ones stay', async () => {
    Object.assign(cfg.thresholds, { maxChangedFiles: 1000, maxChangedLines: 100000 })
    const many = Array.from({ length: 700 }, (_, i): F => ({ severity: 'LOW', title: `Distinct problem number ${i} here`, file: `src/dir/sub/f${i}.ts`, lines: '3', body: `Body ${i}.` }))
    fake.hooks.files = many.map(f => ({ path: f.file!, status: 'added' }))
    fake.hooks.diff = many.map(f => bulk(f.file!, 5)).join('')
    found = many
    await run()
    const body = summary().body
    expect(body.length).toBeLessThanOrEqual(32_000)
    const parsed = parseCompactBody(body)
    expect(parsed.findings.length + (record().inline.compact.ledger_full ? 1 : 0)).toBeGreaterThan(0)
    expect(parsed.ledger.ids).toBe(Math.max(...parsed.findings.map(f => f.k)))
  })
})

// --- regressions and the remaining paths ---


const FROZEN_REVIEW = structuredClone(REVIEW_OUTPUT_SCHEMA)
const FROZEN_JUDGE = structuredClone(JUDGE_OUTPUT_SCHEMA)
const FROZEN_BREADTH = structuredClone(BREADTH_OUTPUT_SCHEMA)
const FROZEN_STATE_RE = /^\*inline-state v1 \| n=([1-9][0-9]{0,5}) \| commits=((?:[0-9a-f]{12}(?:,[0-9a-f]{12}){0,999})?) \| sig=([0-9a-f]{16})\*$/
const threadsSummaries = () => fake.comments.filter(c => !c.parentId && !c.inline && c.body.startsWith(SUMMARY_HEADER))
const lastLine = (b: string): string => b.trimEnd().split('\n').pop()!

describe('threads stays what it was', () => {
  beforeEach(() => { delete cfg.review.inlineView })

  it('T2: a human comment starting with the compact header changes nothing', async () => {
    found = [POOL, NULLS]
    await run()
    fake.add({ body: '### Review findings\n\nhi there', authorIds: ['dev'] })
    push(HEAD_B)
    fake.hooks.commitDiff = () => delta('src/three.ts', 15, 'x')
    await run()
    expect(record().inline.untrusted_markers).toBe(0)
    expect(threadsSummaries()).toHaveLength(1)

    fake = makeFake()
    fake.hooks.identity = null
    cfg.review.inlineAgentAccountId = ME
    fake.hooks.diff = DIFF
    fake.hooks.files = FILES
    fake.hooks.commitDiff = () => delta('src/three.ts', 15, 'x')
    await run()
    fake.add({ body: '### Review findings\n\nhi there', authorIds: ['dev'] })
    push(HEAD_B)
    await run()
    expect(record().inline.outcome).not.toBe('identity_mismatch')
    cfg.review.inlineAgentAccountId = ''
  })

  it('T3: every threads-written summary ends with a state line the frozen reader accepts, and verifies to exactly n and commits', async () => {
    found = [POOL, NULLS]
    await run()
    push(HEAD_B)
    fake.hooks.commitDiff = () => delta('src/three.ts', 15, 'x')
    await run()
    await run('re-review')
    await run('clean')
    const bodies = [...fake.editBodies, ...threadsSummaries().map(c => c.body)]
    expect(bodies.length).toBeGreaterThan(3)
    for (const body of bodies) {
      const m = FROZEN_STATE_RE.exec(lastLine(body))
      expect(m).not.toBeNull()
      expect(verify(body, ME)).toStrictEqual({ n: Number(m![1]), commits: m![2] ? m![2].split(',') : [] })
    }
  })

  it('T6/T7: the shared schemas are never touched, a threads re-review gets no add-on, and the judge hash is the legacy one', async () => {
    found = [POOL, NULLS]
    await run()
    const threadsHash = record().judge_prompt_hash
    push(HEAD_B)
    fake.hooks.commitDiff = () => delta('src/three.ts', 15, 'x')
    completeStructured.mockClear()
    await run()
    const review = completeStructured.mock.calls.find(c => c[2]?.properties?.summary && c[2].properties.findings)!
    expect(review[0]).not.toContain('PRIOR FINDING STATUS')
    expect(review[2]).toBe(REVIEW_OUTPUT_SCHEMA)
    expect(judgeCalls().every(c => c[2] === JUDGE_OUTPUT_SCHEMA && !String(c[1]).includes('Fixed Claims to Confirm') && !c[0].includes('FIXED CLAIMS'))).toBe(true)

    cfg.review.inlineView = 'compact'
    fake = makeFake()
    fake.hooks.diff = DIFF
    fake.hooks.files = FILES
    fake.hooks.commitDiff = () => delta('src/one.ts', 5, FIX_LINE)
    found = [POOL, NULLS]
    await run()
    expect(record().judge_prompt_hash).toBe(threadsHash)
    const firstPromptHash = record().prompt_hash
    push(HEAD_B)
    claims = [{ id: 'F1', status: 'fixed', evidence: FIX_LINE }]
    found = [RACE]
    await run()
    expect(record().prompt_hash).toBe(firstPromptHash)
    expect(reviewOutputSchema(false)).toBe(REVIEW_OUTPUT_SCHEMA)
    expect(judgeOutputSchema(false, false)).toBe(JUDGE_OUTPUT_SCHEMA)
    expect(REVIEW_OUTPUT_SCHEMA).toEqual(FROZEN_REVIEW)
    expect(BREADTH_OUTPUT_SCHEMA).toEqual(FROZEN_BREADTH)
    expect(JUDGE_OUTPUT_SCHEMA).toEqual(FROZEN_JUDGE)
    const compactReview = completeStructured.mock.calls.filter(c => c[2]?.properties?.prior_status).at(-1)!
    expect(compactReview[0]).toContain('PRIOR FINDING STATUS')
    expect(compactReview[2]).not.toBe(REVIEW_OUTPUT_SCHEMA)
  })

  it('T8: the benchmark never builds the engine and its settings line never mentions the view', () => {
    cfg.review.inlineView = 'compact'
    expect(selectInlineEngine(makeFake().adapter, (() => undefined) as never)).toBeUndefined()
    expect(readFileSync(new URL('../../benchmark.ts', import.meta.url), 'utf-8')).not.toMatch(/inlineView|INLINE_VIEW/)
  })

  it('T9/T10: with the inline flag off the view setting is never read, and a cfg without the setting means threads', async () => {
    cfg.review.inlineReviews = false
    cfg.review.inlineView = 'compact'
    expect(selectInlineEngine(makeFake().adapter)).toBeUndefined()
    cfg.review.inlineReviews = true
    delete cfg.review.inlineView
    found = [POOL]
    await run()
    expect(threadsSummaries()).toHaveLength(1)
    expect(fake.comments.some(c => c.inline)).toBe(true)
  })

  it('T11: a PR with 0.0.66/0.0.67 forms stays threads under compact, with bodies and records identical to unset', async () => {
    const build = async (view: string | undefined) => {
      fake = makeFake()
      fake.hooks.diff = DIFF
      fake.hooks.files = FILES
      fake.hooks.commitDiff = () => delta('src/three.ts', 15, 'x')
      if (view) cfg.review.inlineView = view
      else delete cfg.review.inlineView
      fake.add({ body: `**HIGH – Pool leaks connections**\n\nConnections are never released.\n\n*Finding F1 | opened at ${HEAD12}*`, authorIds: [ME], inline: { path: 'src/one.ts', line: 5 } })
      fake.add({
        body: withState([LEGACY_HEADER_LINE, LEGACY_HEADER_TAG, '', '### Summary', 'Old narrative.', '', '### Findings', '**Open threads: resolve when fixed**', '', '- **HIGH – Pool leaks connections** (`src/one.ts:5@' + HEAD12 + '`) · F1 · [thread](https://x/c/1) · changed in this push', '', '### Review History', '- Review 1 · ' + HEAD12 + ' · 1 finding, 1 new thread · 1 reported fixed · 1 cleanup'].join('\n'), { n: 1, commits: [HEAD12] }, ME),
        authorIds: [ME],
      })
      push(HEAD_B)
      found = [POOL, RACE]
      const r = await run()
      const { timestamp: _t, duration_ms: _d, ...rest } = r as Record<string, unknown>
      return { rest, bodies: fake.comments.map(c => c.body), edits: fake.editBodies }
    }
    const unset = await build(undefined)
    const compact = await build('compact')
    expect(compact).toEqual(unset)
    expect(unset.bodies.some(b => b.startsWith(COMPACT_HEADER))).toBe(false)
    expect(unset.bodies.some(b => b.includes('F2'))).toBe(true)
  })
})

describe('registry', () => {
  it('a compact summary verifies against any id of the agent, threads keeps the first id only', async () => {
    fake.hooks.identity = { ids: [ME, 'second'], names: ['review-bot'] }
    await firstReview()
    const { selectSummary } = await import('../registry.js')
    const thread = (body: string) => ({ root: { id: '1', seq: 1, body, author: 'bot', authorIds: [ME], createdOn: '', url: '' }, resolved: false, comments: [] })
    const id = { status: 'api' as const, ids: ['second', ME], names: [], agentId: 'second' }
    expect(selectSummary([thread(summary().body)], id)).toMatchObject({ kind: 'found', check: 'valid', compact: true })
    const threadsBody = withState([SUMMARY_HEADER, '', 'x'].join('\n'), { n: 1, commits: [HEAD12] }, ME)
    expect(selectSummary([thread(threadsBody)], id)).toMatchObject({ kind: 'found', check: 'tampered' })
  })
})

describe('identity drift and salvage', () => {
  it('a summary signed under another id of the agent is kept as rows, flagged salvaged and re-reviewed in full', async () => {
    fake.hooks.identity = { ids: ['uuid-1', ME], names: ['review-bot'] }
    await firstReview()
    expect(verify(summary().body, 'uuid-1')).not.toBeNull()
    fake.hooks.identity = null
    cfg.review.inlineAgentAccountId = ME
    push(HEAD_B)
    found = [RACE]
    claims = [{ id: 'F1', status: 'fixed', evidence: FIX_LINE }]
    await run()
    expect(record().inline).toMatchObject({ summary_check: 'tampered', compact: { salvaged: true } })
    expect(rows().map(f => f.id)).toEqual(['F1', 'F2', 'F3', 'F4'])
    expect(rowOf('F1').status).toBe('open')
    expect(completeStructured.mock.calls.filter(c => c[2]?.properties?.prior_status)).toHaveLength(0)
    expect(verify(summary().body, ME)).toEqual({ n: 2, commits: [B12] })
    cfg.review.inlineAgentAccountId = ''
  })
})

describe('suggested fixes and bundles', () => {
  it('ENABLE_SUGGESTED_FIXES leaves the body text and no fix block in a row', async () => {
    cfg.judge.suggestedFixes = true
    found = [POOL]
    await run()
    expect(summary().body).not.toMatch(/```|Suggested fix/)
    expect(rowOf('F1').body).toBe('Connections are never released.')
  })

  it('a bundled run with a declined bundle puts the note under the groups; claims merge and each bundle judge confirms its own', async () => {
    cfg.review.bundledReview = true
    cfg.anthropic.maxInputTokens = 2600
    fake.hooks.diff = PATHS.map(p => bulk(p, 120)).join('')
    found = [POOL, NULLS, RACE]
    const original = completeStructured.getMockImplementation()!
    let decline = 0
    completeStructured.mockImplementation(async (system: string, user: unknown, schema: any, opts: unknown) => {
      if (schema?.properties?.summary && system.includes('## BUNDLED REVIEW')) {
        const files = (system.match(/the diff contains only: (.*?). Review only/)?.[1] ?? '').split(', ')
        if (decline && system.includes(`bundle ${decline} of`)) throw new ContentFilterError({ signal: 'native_refusal', nativeFinishReason: 'refusal' })
        const mine = found.filter(f => files.includes(f.file!))
        return { object: { ...object(mine), ...(schema.properties.prior_status ? { prior_status: claims } : {}) }, usage: plain }
      }
      return original(system, user, schema, opts)
    })
    await run()
    expect(rows().length).toBeGreaterThan(0)
    expect(summary().body).not.toContain(PARTIAL_FILTER_LINE)

    push(HEAD_B)
    fake.hooks.commitDiff = () => delta('src/one.ts', 5, FIX_LINE)
    found = [{ ...RACE, title: 'A new problem in one', file: 'src/one.ts', lines: '30' }]
    claims = [{ id: 'F1', status: 'fixed', evidence: FIX_LINE }]
    completeStructured.mockClear()
    await run()
    expect(rowOf('F1').status).toBe('fixed')
    expect(completeStructured.mock.calls.some(c => c[2]?.properties?.fixed_confirmations && c[2].properties.decisions)).toBe(true)
    expect(confirmOnlyCalls()).toHaveLength(0)
    expect(record().inline.compact.fixed_claims).toEqual([{ id: 'F1', accepted: true, reason: 'ok' }])

    push(HEAD_C)
    decline = 1
    found = []
    claims = []
    await run()
    expect(summary().body).toContain(PARTIAL_FILTER_LINE)
    expect(summary().body.indexOf(PARTIAL_FILTER_LINE)).toBeLessThan(summary().body.indexOf('### Review History'))
  })
})

describe('warnings and judge sanity', () => {
  const warnings = (): string[] => vi.mocked(console.warn).mock.calls.map(c => String(c[0]))

  it.each([
    [[ME], true],
    [['557058:1b7a2e3c-0000-4000-8000-000000000000'], false],
    [['5b10a2844c20165700ede21g'.replace('g', '1')], false],
    [['1b7a2e3c-0000-4000-8000-000000000000'], true],
  ])('the account id check on %j warns: %s', async (ids, warns) => {
    vi.mocked(console.warn).mockClear()
    fake.hooks.identity = { ids, names: ['review-bot'] }
    cfg.review.inlineAgentAccountId = ''
    await run()
    expect(warnings().some(w => w.includes('mention id'))).toBe(warns)
  })

  it('the flag-off setting warns once and a benchmark does not', () => {
    cfg.review.inlineReviews = false
    vi.mocked(console.warn).mockClear()
    expect(selectInlineEngine(makeFake().adapter)).toBeUndefined()
    expect(warnings().filter(w => w.includes('INLINE_VIEW=compact'))).toHaveLength(1)
    vi.mocked(console.warn).mockClear()
    expect(selectInlineEngine(makeFake().adapter, (() => undefined) as never)).toBeUndefined()
    expect(warnings()).toEqual([])
  })

  it('a slop section lens warns that compact has no Cleanup block', async () => {
    Object.assign(cfg.lenses, { enabled: true, list: 'slop' })
    vi.mocked(console.warn).mockClear()
    await run()
    expect(warnings().some(w => w.includes('no Cleanup block'))).toBe(true)
  })

  it('compact retries the judge on undecided candidates only, threads also on a stub summary', async () => {
    const original = completeStructured.getMockImplementation()!
    const stub = (system: string, user: unknown, schema: any, opts: unknown) => original(system, user, schema, opts).then((r: any) => (schema.properties.decisions?.items?.properties?.reason_category ? { ...r, object: { ...r.object, summary: 'x' } } : r))
    completeStructured.mockImplementation(stub)
    found = [POOL]
    await run()
    expect(judgeCalls()).toHaveLength(1)

    completeStructured.mockClear()
    delete cfg.review.inlineView
    fake = makeFake()
    fake.hooks.diff = DIFF
    fake.hooks.files = FILES
    await run().catch(() => undefined)
    expect(judgeCalls().length).toBeGreaterThan(1)
    cfg.review.inlineView = 'compact'
  })

  it('a quiet re-review (nothing new, nothing open) still resolves a claim with one claims-only call', async () => {
    await firstReview()
    push(HEAD_B)
    found = []
    stillOpen = 0
    claims = [{ id: 'F1', status: 'fixed', evidence: FIX_LINE }]
    await run()
    expect(confirmOnlyCalls()).toHaveLength(1)
    expect(rowOf('F1').status).toBe('fixed')
  })
})

import { remainderProbe } from '../../review/usage.js'

describe('review fixes: promptCache, G1 and verdict handling', () => {
  const claimF1 = (): void => { claims = [{ id: 'F1', status: 'fixed', evidence: FIX_LINE }] }
  const reviewCalls = () => completeStructured.mock.calls.filter(c => c[2]?.properties?.summary && c[2].properties.findings)

  it('compact with promptCache on a re-review still sends prior_status and closes a confirmed claim', async () => {
    await firstReview()
    cfg.review.promptCache = true
    push(HEAD_B)
    found = [RACE]
    claimF1()
    await run()
    expect(reviewCalls().some(c => c[2].properties.prior_status)).toBe(true)
    expect(rowOf('F1').status).toBe('fixed')
  })

  it('G1: a forced run and a failed delta fetch send no claim request and close nothing', async () => {
    await firstReview()
    push(HEAD_B)
    claimF1()
    await run('re-review')
    expect(reviewCalls().at(-1)![2].properties.prior_status).toBeUndefined()
    expect(rowOf('F1').status).toBe('open')

    push(HEAD_C)
    fake.hooks.commitDiff = () => httpErr(500)
    await run()
    expect(reviewCalls().at(-1)![2].properties.prior_status).toBeUndefined()
    expect(rowOf('F1').status).toBe('open')
    expect(confirmOnlyCalls()).toHaveLength(0)
  })

  it('G1: a reviewer no_change answer closes nothing and asks nobody to confirm', async () => {
    await firstReview()
    push(HEAD_B)
    claimF1()
    noChangeReply = true
    await run()
    expect(rowOf('F1').status).toBe('open')
    expect(confirmOnlyCalls()).toHaveLength(0)
  })

  it('G1: the first run after a content-filter notice has no claims', async () => {
    completeStructured.mockRejectedValueOnce(new ContentFilterError({ signal: 'native_refusal', nativeFinishReason: 'refusal' }))
    found = [POOL]
    await run()
    push(HEAD_B)
    found = [POOL]
    claimF1()
    await run()
    expect(rows().every(f => f.status === 'open')).toBe(true)
    expect(confirmOnlyCalls()).toHaveLength(0)
  })

  it.each([['not_fixed', 'judge_not_fixed'], ['missing', 'judge_missing'], ['dup', 'judge_unsure']])('judge verdict %s keeps the row open as %s', async (verdict, reason) => {
    await firstReview()
    push(HEAD_B)
    found = [RACE]
    claimF1()
    verdicts = { F1: verdict }
    await run()
    expect(rowOf('F1').status).toBe('open')
    expect(record().inline.compact.fixed_claims).toEqual([{ id: 'F1', accepted: false, reason }])
  })

  it('conflicting reviewer prior_status entries for one id make no claim', async () => {
    await firstReview()
    push(HEAD_B)
    found = [RACE]
    claims = [{ id: 'F1', status: 'fixed', evidence: FIX_LINE }, { id: 'F1', status: 'still_open', evidence: '' }]
    await run()
    expect(rowOf('F1').status).toBe('open')
    expect(record().inline.compact.fixed_claims).toEqual([])
  })

  it('a claim on a file deleted in the same delta ends code removed, not fixed', async () => {
    await firstReview()
    push(HEAD_B)
    const gone = Array.from({ length: 10 }, (_, i) => `-const line${i + 1} = ${i + 1}`)
    fake.hooks.commitDiff = () => ['diff --git a/src/one.ts b/src/one.ts', 'deleted file mode 100644', 'index 1111111..0000000', '--- a/src/one.ts', '+++ /dev/null', '@@ -1,10 +0,0 @@', ...gone, ''].join('\n')
    fake.hooks.diff = DIFF.split(/(?=^diff --git )/m).filter(s => !s.includes('src/one.ts')).join('')
    fake.hooks.files = FILES.filter(f => f.path !== 'src/one.ts')
    found = [RACE]
    claims = [{ id: 'F1', status: 'fixed', evidence: 'const line5 = 5' }]
    await run()
    expect(rowOf('F1')).toMatchObject({ status: 'removed', closed: 2 })
  })

  it('a whitespace-only reformat of the flagged line is not a fix (G3)', async () => {
    await firstReview()
    push(HEAD_B)
    fake.hooks.commitDiff = () => ['diff --git a/src/one.ts b/src/one.ts', 'index 1111111..2222222 100644', '--- a/src/one.ts', '+++ b/src/one.ts', '@@ -5,1 +5,1 @@', '-  const pool = open()', '+const pool = open()', ''].join('\n')
    found = [RACE]
    claims = [{ id: 'F1', status: 'fixed', evidence: 'const pool = open()' }]
    await run()
    expect(rowOf('F1').status).toBe('open')
    expect(record().inline.compact.fixed_claims).toEqual([{ id: 'F1', accepted: false, reason: 'g3' }])
  })

  it('a refresh on a salvaged summary keeps a valid review count', async () => {
    fake.hooks.identity = { ids: ['uuid-1', ME], names: ['review-bot'] }
    await firstReview()
    fake.hooks.identity = null
    cfg.review.inlineAgentAccountId = ME
    mention(summary().id, 'F3 stays, by design.')
    replyWith('Noted.', [decide('F3', 'F3 stays, by design.')])
    await run()
    cfg.review.inlineAgentAccountId = ''
    expect(verify(summary().body, ME)?.n).toBeGreaterThan(0)
  })

  it('a fold at load is persisted on a same-head rerun', async () => {
    await firstReview()
    mention(summary().id, 'F3 stays, by design.')
    replyWith('Noted.', [decide('F3', 'F3 stays, by design.')])
    fake.hooks.failEdit = n => (n >= 2 ? httpErr(500) : undefined)
    await run().catch(() => undefined)
    fake.hooks.failEdit = undefined
    expect(rowOf('F3').status).toBe('open')
    await run()
    expect(rowOf('F3').status).toBe('ignored')
  })
})

describe('review fixes: claims-only and lens-only judges', () => {
  const claimF1 = (): void => { claims = [{ id: 'F1', status: 'fixed', evidence: FIX_LINE }] }

  it('a claims-only generic failure records failed, closes nothing and keeps its usage in the totals', async () => {
    await firstReview()
    push(HEAD_B)
    found = []
    claimF1()
    confirmFail = Object.assign(new Error('boom'), { usage: { input_tokens: 777, output_tokens: 3 } })
    await run()
    expect(rowOf('F1').status).toBe('open')
    expect(record().inline.compact.fixed_confirm).toMatchObject({ status: 'failed', tokens: null })
    expect(record().tokens.input).toBeGreaterThanOrEqual(777)
  })

  it('cost_usd includes the claims-only call, priced at the judge model, with no remainder fallback', async () => {
    await firstReview()
    push(HEAD_B)
    found = []
    claimF1()
    confirmUsage = { input_tokens: 2_000_000, output_tokens: 0 }
    const before = remainderProbe.fallbacks
    await run()
    const fc = record().inline.compact.fixed_confirm
    expect(fc.cost_usd).toBeGreaterThan(0.5)
    expect(record().cost_usd).toBeGreaterThanOrEqual(fc.cost_usd)
    expect(record().cost_usd - fc.cost_usd).toBeLessThan(0.05)
    expect(remainderProbe.fallbacks).toBe(before)
  })

  it('a lens-only re-review judge carries the confirm block; a failed one falls back to one claims-only call', async () => {
    Object.assign(cfg.lenses, { enabled: true, list: 'rel' })
    await firstReview()
    push(HEAD_B)
    found = []
    lensFound = [{ ...RACE, title: 'A lens finding', file: 'src/one.ts', lines: '5', body: 'x', type: 'reliability' } as F]
    claimF1()
    await run()
    expect(completeStructured.mock.calls.some(c => c[2]?.properties?.decisions && c[2].properties.fixed_confirmations)).toBe(true)
    expect(confirmOnlyCalls()).toHaveLength(0)
    expect(rowOf('F1').status).toBe('fixed')

    fake = makeFake()
    fake.hooks.diff = DIFF
    fake.hooks.files = FILES
    fake.hooks.commitDiff = () => delta('src/one.ts', 5, FIX_LINE)
    await firstReview()
    push(HEAD_B)
    found = []
    judgeFail = new Error('judge down')
    completeStructured.mockClear()
    await run()
    expect(confirmOnlyCalls()).toHaveLength(1)
    expect(rowOf('F1').status).toBe('fixed')
  })

  it('the threads lens-only judge keeps no claim fields', async () => {
    delete cfg.review.inlineView
    Object.assign(cfg.lenses, { enabled: true, list: 'rel' })
    found = [POOL]
    await run()
    push(HEAD_B)
    found = []
    lensFound = [{ ...RACE, title: 'A lens finding', file: 'src/one.ts', lines: '5', body: 'x', type: 'reliability' } as F]
    completeStructured.mockClear()
    fake.hooks.commitDiff = () => delta('src/one.ts', 5, FIX_LINE)
    await run()
    expect(completeStructured.mock.calls.every(c => !c[2]?.properties?.fixed_confirmations)).toBe(true)
  })
})

describe('review fixes: bundles, mentions and size', () => {
  it('bundled: the bundle with findings confirms its own claim, the empty one goes to one claims-only call', async () => {
    cfg.review.bundledReview = true
    cfg.anthropic.maxInputTokens = 2600
    fake.hooks.diff = PATHS.map(p => bulk(p, 120)).join('')
    const original = completeStructured.getMockImplementation()!
    completeStructured.mockImplementation(async (system: string, user: unknown, schema: any, opts: unknown) => {
      if (schema?.properties?.summary && system.includes('## BUNDLED REVIEW')) {
        const files = (system.match(/the diff contains only: (.*?). Review only/)?.[1] ?? '').split(', ')
        return { object: { ...object(found.filter(f => files.includes(f.file!))), ...(schema.properties.prior_status ? { prior_status: claims } : {}) }, usage: plain }
      }
      return original(system, user, schema, opts)
    })
    found = [POOL, NULLS]
    await run()
    push(HEAD_B)
    fake.hooks.commitDiff = () => delta('src/one.ts', 5, FIX_LINE) + delta('src/two.ts', 10, 'if (!user) return')
    found = [{ ...RACE, title: 'New one problem', file: 'src/one.ts', lines: '30' }]
    claims = [{ id: 'F1', status: 'fixed', evidence: FIX_LINE }, { id: 'F2', status: 'fixed', evidence: 'if (!user) return' }]
    completeStructured.mockClear()
    await run()
    const piggy = completeStructured.mock.calls.filter(c => c[2]?.properties?.decisions && c[2].properties.fixed_confirmations)
    expect(piggy).toHaveLength(1)
    expect(piggy[0][2].properties.fixed_confirmations.items.properties.id.enum).toEqual(['F1'])
    expect(confirmOnlyCalls()).toHaveLength(1)
    expect(confirmOnlyCalls()[0][2].properties.fixed_confirmations.items.properties.id.enum).toEqual(['F2'])
    expect(rowOf('F1').status).toBe('fixed')
    expect(rowOf('F2').status).toBe('fixed')
  })

  it('an id-shaped @{...} mention is a question and records a decision', async () => {
    const ID = '557058:1b7a2e3c-0000-4000-8000-000000000000'
    fake.hooks.identity = { ids: [ID], names: ['review-bot'] }
    fake.hooks.author = () => ID
    await firstReview()
    fake.add({ parentId: summary().id, body: `@{${ID}} F3 stays, by design.`, authorIds: ['dev'] })
    replyWith('Noted.', [decide('F3', 'F3 stays, by design.')])
    await run()
    expect(rowOf('F3').status).toBe('ignored')
  })

  it('300 findings above the collapse threshold keep every id and status across three runs, with no empty-title row', async () => {
    const many = Array.from({ length: 300 }, (_, i): F => ({ severity: 'LOW', title: `Distinct problem number ${i} found in the handler of this module`, file: `src/some/deeper/module/component-${i}.ts`, lines: '3', body: `A fairly long body for finding ${i} that takes room in the comment. ${'x'.repeat(60)}` }))
    fake.hooks.files = many.map(f => ({ path: f.file!, status: 'added' }))
    fake.hooks.diff = many.map(f => bulk(f.file!, 10)).join('')
    Object.assign(cfg.thresholds, { maxChangedFiles: 1000, maxChangedLines: 100000 })
    found = many
    await run()
    expect(record().inline.rows_collapsed).toBeGreaterThan(0)
    push(HEAD_B)
    fake.hooks.commitDiff = () => delta('src/some/deeper/module/component-299.ts', 3, FIX_LINE)
    claims = [{ id: 'F300', status: 'fixed', evidence: FIX_LINE }]
    found = []
    await run()
    expect(rowOf('F300').status).toBe('fixed')
    push(HEAD_C)
    claims = []
    await run()
    const after = rows()
    expect(after.map(f => f.id)).toEqual(many.map((_, i) => `F${i + 1}`))
    expect(after.filter(f => f.status === 'open')).toHaveLength(299)
    expect(summary().body).not.toMatch(/– \*\*/)
    expect(summary().body.length).toBeLessThanOrEqual(32_000)
  })
})

describe('recreated summary', () => {
  it('resets seen when the summary root is created anew, and a later mention reply in the new thread is applied', async () => {
    await firstReview()
    mention(summary().id, 'F3 stays, by design.')
    replyWith('Noted.', [decide('F3', 'F3 stays, by design.')])
    await run()
    expect(parseCompactBody(summary().body).ledger.seen).toBeGreaterThan(0)
    push(HEAD_B)
    fake.hooks.commitDiff = () => delta('src/three.ts', 15, 'x')
    found = []
    const old = summary().id
    fake.hooks.failEdit = () => {
      const at = fake.comments.findIndex(c => c.id === old)
      if (at < 0) return undefined
      fake.comments.splice(at, 1)
      return httpErr(404)
    }
    await run()
    fake.hooks.failEdit = undefined
    expect(summary().id).not.toBe(old)
    expect(parseCompactBody(summary().body).ledger.seen).toBe(0)
    mention(summary().id, 'F2 stays, by design.')
    replyWith('Noted.', [decide('F2', 'F2 stays, by design.')])
    await run()
    expect(rowOf('F2').status).toBe('ignored')
  })
})

describe('REPLY_MODE=mention is the unset compact behaviour', () => {
  const SCENARIOS: Array<[string, () => Promise<void>]> = [
    ['ignore by id', async () => {
      await firstReview()
      mention(summary().id, 'F3 stays, by design.')
      replyWith('Understood.', [decide('F3', 'F3 stays, by design.')])
      await run()
    }],
    ['title match', async () => {
      await firstReview()
      mention(summary().id, "I'll leave the timeout one, 30000 matches the vendor SLA.")
      replyWith('Noted.', [decide('F3', "I'll leave the timeout one, 30000 matches the vendor SLA.", { matched_by: 'title' })])
      await run()
    }],
    ['ambiguous', async () => {
      await firstReview()
      mention(summary().id, "I'll leave the config one.")
      replyWith('Which one do you mean?', [])
      await run()
    }],
    ['no mention', async () => {
      await firstReview()
      fake.add({ parentId: summary().id, body: 'F3 stays, by design.', authorIds: ['dev'] })
      await run()
    }],
    ['undo', async () => {
      await firstReview()
      mention(summary().id, 'F3 stays, by design.')
      replyWith('Noted.', [decide('F3', 'F3 stays, by design.')])
      await run()
      mention(summary().id, 'F3 still applies.')
      replyWith('Reopened.', [decide('F3', 'F3 still applies.', { action: 'reopen' })])
      await run()
    }],
    ['reopen fixed', async () => {
      await firstReview()
      push(HEAD_B)
      claims = [{ id: 'F1', status: 'fixed', evidence: FIX_LINE }]
      found = []
      await run()
      mention(summary().id, 'F1 is not fixed, it still crashes on an empty file.')
      replyWith('Reopened.', [decide('F1', 'F1 is not fixed, it still crashes on an empty file.', { action: 'reopen' })])
      await run()
    }],
    ['budget at the limit', async () => {
      cfg.reply.maxComments = 1
      await firstReview()
      mention(summary().id, 'why?')
      reply = (schema: any) => ({ through: schema.properties.through.enum.at(-1), text: 'because', decisions: [] })
      await run()
      mention(summary().id, 'and why this?')
      await run()
    }],
    ['decline', async () => {
      await firstReview()
      mention(summary().id, 'why?')
      failSummaryReply = new ContentFilterError({ signal: 'native_refusal', nativeFinishReason: 'refusal', usage: { input_tokens: 100, output_tokens: 0, cost_usd: 0.001 } })
      await run()
    }],
    ['dedup', async () => {
      await firstReview()
      await run()
    }],
  ]

  const snap = () => JSON.parse(JSON.stringify({
    comments: fake.comments.map(c => ({ id: c.id, parentId: c.parentId ?? null, inline: c.inline ?? null, resolved: !!c.resolved, authorIds: c.authorIds, body: c.body })),
    calls: fake.calls, edits: fake.editBodies,
    models: completeStructured.mock.calls.map(([system, user, schema]) => ({ system, user, schema })),
    record: (({ timestamp: _t, duration_ms: _d, ...r }) => r)(record()),
  }))
  const setMode = (mode?: string): void => { if (mode) (cfg.reply as Record<string, unknown>).mode = mode; else delete (cfg.reply as Record<string, unknown>).mode }
  afterEach(() => setMode())

  it.each(SCENARIOS)('%s', async (_name, go) => {
    await go()
    const expected = snap()
    resetWorld()
    setMode('mention')
    await go()
    const actual = snap()
    expect(actual.record.reply_mode).toBe('mention')
    delete actual.record.reply_mode
    expect(actual).toEqual(expected)
  })
})
