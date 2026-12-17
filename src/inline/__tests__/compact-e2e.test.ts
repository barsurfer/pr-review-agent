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
import { COMPACT_HEADER, helpLine, parseCompactBody, parseCompactHistory, type Finding } from '../compact-rows.js'
import { parseAnswerMarker, SUMMARY_HEADER, LEGACY_HEADER_LINE, LEGACY_HEADER_TAG } from '../markers.js'
import { splitAnyState, verify, verifyAny, withState, withStateV2 } from '../state.js'
import { v1Summary } from './compact-v1.js'
import { makeFake, httpErr, ME, HEAD, HEAD12, type Fake } from './fake-bitbucket.js'
import { REVIEW_OUTPUT_SCHEMA, JUDGE_OUTPUT_SCHEMA, BREADTH_OUTPUT_SCHEMA, reviewOutputSchema, judgeOutputSchema, PRIOR_STATUS_ADDON, PRIOR_STATUS_ADDON_CROSS_FILE, JUDGE_FIXED_CLAIMS, JUDGE_CROSS_FILE_CLAIMS } from '../../review/client.js'
import { selectInlineEngine } from '../engine.js'
import { runCompactSummaryReplies } from '../compact-replies.js'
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
let claims: Array<{ id: string; status: 'fixed' | 'still_open'; evidence: string; evidence_file?: string }> = []
let verdicts: Record<string, string> = {}
let reply: (schema: any, user: string) => object = () => ({})
let failSummaryReply: Error | undefined
let replyUsage: Record<string, number> = plain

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
      return { object: reply(schema, String(user)), usage: replyUsage }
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
  Object.assign(cfg.review, { inlineReviews: true, inlineLowThreads: false, inlineAgentAccountId: '', inlineHide: [], inlineView: 'compact', promptCache: false, secondLook: false, bundledReview: false, effort: '', todoScan: false, compactCrossFileFixes: false })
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
  replyUsage = plain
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
    expect(body.startsWith(`${COMPACT_HEADER}\n\n*Reply here and @mention this bot`)).toBe(true)
    expect(body).toContain('#### F1 · HIGH – Pool leaks connections\n`src/one.ts:5` · found in review 1 · ' + HEAD12.slice(0, 7) + '\n\n  Connections are never released.')
    expect(body).toContain('#### F3 · LOW – Timeout is a magic number')
    expect(body).toContain('- Review 1 · ' + HEAD12.slice(0, 7) + ' · 3 new · 3 open')
    expect(body).not.toMatch(/Merge Confidence|Inline review by/)
    expect(verifyAny(body, ME)).toEqual({ state: { n: 1, commits: [HEAD12] }, version: 2 })
    expect(body.trimEnd().split('\n').pop()).toBe(`*inline-state v2 n=1 c=${HEAD12} o=${HEAD12}:F1.F2.F3 i=3 chk=${body.trimEnd().slice(-17, -1)}*`)
    expect(body).toContain('\n\n---\n\n**Review history**\n\n')
    expect(record().inline).toMatchObject({ view: 'compact', outcome: 'written', roots: { posted: 0 }, compact: { new: 3, rows: { open: 3 } } })
  })

  it('a clean PR says there are no open findings and nothing else', async () => {
    await run()
    expect(summary().body).toContain('### Review findings\n\nNo open findings in this review. A human review is still required.\n\n---\n\n**Review history**\n\n- Review 1 · ' + HEAD12.slice(0, 7) + ' · no new findings')
    expect(summary().body).not.toContain('@mention this bot')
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

describe('opening commit', () => {
  it('the commit on a finding is the one it was first found at, whatever the row base does on later reviews', async () => {
    await firstReview()
    push(HEAD_B)
    found = [RACE]
    await run()
    push(HEAD_C)
    found = []
    await run()
    const body = summary().body
    expect(body).toContain('`src/one.ts:5` · found in review 1 · ' + HEAD12.slice(0, 7) + '\n')
    expect(body).toContain('found in review 2 · ' + B12.slice(0, 7) + '\n')
    expect(rowOf('F1')).toMatchObject({ opened: HEAD12 })
    expect(rowOf('F4')).toMatchObject({ opened: B12 })
    expect(rowOf('F1').base).toBe(C12)
    expect(new Set(parseCompactBody(body).state!.o!.map(g => g.commit + ":" + g.ids.join(".")))).toEqual(new Set([HEAD12 + ":F1.F2.F3", B12 + ":F4"]))
  })

  it('a reopened row keeps the commit it was first found at', async () => {
    await firstReview()
    push(HEAD_B)
    found = []
    claims = [{ id: 'F1', status: 'fixed', evidence: FIX_LINE }]
    await run()
    mention(summary().id, 'F1 still applies.')
    replyWith('', [decide('F1', 'F1 still applies.', { action: 'reopen' })])
    await run()
    expect(rowOf('F1')).toMatchObject({ status: 'reopened', opened: HEAD12 })
    expect(summary().body).toContain('found in review 1 · ' + HEAD12.slice(0, 7) + ' · reopened by')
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
    expect(body).toContain('**Fixed**\n\n- F1 · HIGH – Pool leaks connections')
    expect(body).toContain(' · fixed in review 2: `' + FIX_LINE + '`')
    expect(body).toContain('- Review 2 · ' + B12.slice(0, 7) + ' · 1 new · 1 fixed · 3 open')
    expect(body).toContain('- F1: Connections are never released.')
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
    expect(record().inline.compact.fixed_claims).toEqual([{ id: 'F1', accepted: false, reason: 'g2', window: 'delta', widen: { status: 'same_window', found: HEAD12, delta_reason: 'g2' } }])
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

  it('empty text with a valid decision: the app writes the answer and the decision is recorded in the same run', async () => {
    await firstReview()
    const q = mention(summary().id, 'F3 stays, by design.')
    replyWith('', [decide('F3', 'F3 stays, by design.')])
    await run()
    const answer = answerBodies()[0]
    expect(answer).toContain('Marked F3 as ignored.')
    expect(answer).toContain('*Recorded: F3 · Timeout is a magic number (`src/two.ts:20`) · ignored by dev · comment ' + q + ' · "F3 stays, by design."*')
    expect(answer).toContain('Mention me and say "F3 still applies".')
    expect(parseAnswerMarker(answer)).toMatchObject({ target: 'summary', through: String(q) })
    expect(parseAnswerMarker(answer)!.model).toBeUndefined()
    expect(answer).not.toContain('claude-')
    expect(answer.trimEnd().split('\n').pop()).toMatch(/^\*Answer on summary \| through \d+( \| Build [^|*]+)?\*$/)
    expect(rowOf('F3')).toMatchObject({ status: 'ignored' })
    expect(completeStructured.mock.calls.filter(c => c[2]?.properties?.through)).toHaveLength(1)
  })

  it('a decision sentence with <=, [i] and _ is recorded intact and a rerun leaves the row unchanged', async () => {
    const sentence = 'F3 is intended: n <= orders.length and arr[i]_x stay.'
    await firstReview()
    mention(summary().id, sentence)
    replyWith('', [decide('F3', sentence)])
    await run()
    expect(answerBodies()[0]).toContain('"F3 is intended: n <= orders.length and arr\\[i\\]\\_x stay."')
    expect(rowOf('F3').reason).toBe(sentence)
    const before = summary().body
    await run()
    expect(summary().body).toBe(before)
  })

  const replyCalls = (): number => completeStructured.mock.calls.filter(c => c[2]?.properties?.through).length
  const REPHRASE = 'I could not produce an answer to this. Please rephrase it or add detail, then mention me again.'

  it('empty text and no decision: one resend, then the app posts the rephrase answer and the question is covered', async () => {
    await firstReview()
    const q = mention(summary().id, 'why is F1 rated HIGH?')
    replyWith('', [])
    await run()
    expect(replyCalls()).toBe(2)
    expect(answerBodies()).toHaveLength(1)
    expect(answerBodies()[0]).toContain(REPHRASE)
    expect(parseAnswerMarker(answerBodies()[0])).toMatchObject({ target: 'summary', through: String(q) })
    await run()
    expect(replyCalls()).toBe(2)
  })

  it('REPLY_MODE=on ends the rephrase answer with "reply again"', async () => {
    (cfg.reply as { mode?: string }).mode = 'on'
    await firstReview()
    mention(summary().id, 'why is F1 rated HIGH?')
    replyWith('', [])
    await run()
    expect(answerBodies()[0]).toContain('then reply again.')
    delete (cfg.reply as { mode?: string }).mode
  })

  it('a resend that returns text recovers: one answer, two calls, usage summed', async () => {
    await firstReview()
    mention(summary().id, 'why is F1 rated HIGH?')
    let n = 0
    reply = (schema: any) => ({ through: schema.properties.through.enum.at(-1), text: ++n === 1 ? '' : 'It leaks on error paths.', decisions: [] })
    await run()
    expect(replyCalls()).toBe(2)
    expect(answerBodies()).toEqual([expect.stringContaining('It leaks on error paths.')])
    expect(record().tokens.input).toBeGreaterThanOrEqual(200)
  })

  it('two empty answers with nothing pending post no answer instead of throwing', async () => {
    const view = { target: 'summary', rootId: '1', rootBody: 'root\nstate', pending: [], comments: [] } as never
    completeStructured.mockReset()
    completeStructured.mockResolvedValue({ object: { through: '9', text: '', decisions: [] }, usage: plain })
    const res = await runCompactSummaryReplies({ apiKey: 'k', model: 'm', maxRetries: 0, diff: '', head12: HEAD12, view, findings: [], isAgent: () => false })
    expect(res.answer).toBeNull()
  })

  it('a failure on the resend rethrows the same error carrying both attempts', async () => {
    const view = { target: 'summary', rootId: '1', rootBody: 'root\nstate', pending: [{ id: '9', seq: 1, author: 'dev', body: 'q', createdOn: '' }], comments: [] } as never
    const boom = Object.assign(new Error('boom'), { usage: { input_tokens: 777, output_tokens: 3 } })
    completeStructured.mockReset()
    completeStructured.mockResolvedValueOnce({ object: { through: '9', text: '', decisions: [] }, usage: plain }).mockRejectedValueOnce(boom)
    const err = await runCompactSummaryReplies({ apiKey: 'k', model: 'm', maxRetries: 0, diff: '', head12: HEAD12, view, findings: [], isAgent: () => false }).catch(e => e)
    expect(err).toBe(boom)
    expect(err.usage).toMatchObject({ input_tokens: 877, output_tokens: 53 })
  })

  it('cost_usd sums both reply attempts', async () => {
    await firstReview()
    mention(summary().id, 'why is F1 rated HIGH?')
    replyWith('', [])
    replyUsage = { input_tokens: 10, output_tokens: 5, cost_usd: 0.25 }
    await run()
    expect(record().cost_usd).toBeGreaterThanOrEqual(0.5)
    expect(record().cost_usd).toBeLessThan(0.6)
  })

  it('two decisions with empty text: both are recorded under one lead line', async () => {
    await firstReview()
    const q = mention(summary().id, 'F2 stays, by design. F3 stays, by design.')
    replyWith('', [decide('F2', 'F2 stays, by design.'), decide('F3', 'F3 stays, by design.')])
    await run()
    expect(replyCalls()).toBe(1)
    const a = answerBodies()[0]
    expect(a).toContain('Marked F2 and F3 as ignored.')
    expect(a.match(/\*Recorded: F\d/g)).toHaveLength(2)
    expect(parseAnswerMarker(a)).toMatchObject({ through: String(q) })
    expect(rowOf('F2').status).toBe('ignored')
    expect(rowOf('F3').status).toBe('ignored')
  })

  it('an invalid-quote decision with empty text: resend, then the outcome line, nothing recorded, d3 logged once', async () => {
    await firstReview()
    mention(summary().id, 'F3 stays, by design.')
    replyWith('', [decide('F3', 'something the developer never wrote')])
    await run()
    expect(replyCalls()).toBe(2)
    expect(answerBodies()).toEqual([expect.stringContaining('No decision was recorded for F3; it is still open.')])
    expect(answerBodies()[0]).toContain('when you mention me with one plain sentence such as "F3 is intended because …".')
    expect(answerBodies()[0]).not.toContain(REPHRASE)
    expect(answerBodies()[0]).not.toContain('Recorded:')
    expect(rowOf('F3').status).toBe('open')
    expect(record().inline.compact.decisions).toEqual([{ id: 'F3', action: 'ignore', comment_id: expect.any(String), matched_by: 'id', accepted: false, reason: 'd3' }])
  })

  it('an ignore decision on a finding that is already fixed gets a plain answer: one call, no rephrase, one logged decision, nothing recorded', async () => {
    await firstReview()
    push(HEAD_B)
    found = []
    claims = [{ id: 'F1', status: 'fixed', evidence: FIX_LINE }]
    await run()
    expect(rowOf('F1').status).toBe('fixed')
    completeStructured.mockClear()
    const q = mention(summary().id, 'F1 is intended.')
    replyWith('', [decide('F1', 'F1 is intended.')])
    await run()
    expect(replyCalls()).toBe(1)
    expect(answerBodies()).toEqual([expect.stringContaining('F1 is already marked fixed (review 2), so there is nothing to ignore.')])
    expect(answerBodies()[0]).not.toContain(REPHRASE)
    expect(answerBodies()[0]).not.toContain('Recorded:')
    expect(parseAnswerMarker(answerBodies()[0])).toMatchObject({ target: 'summary', through: String(q) })
    expect(rowOf('F1').status).toBe('fixed')
    expect(record().inline.compact.decisions).toEqual([{ id: 'F1', action: 'ignore', comment_id: expect.any(String), matched_by: 'id', accepted: false, reason: 'd5' }])
    await run()
    expect(replyCalls()).toBe(1)
  })

  it('a second ignore on an already ignored finding says so; a reopen of a fixed one still applies', async () => {
    await firstReview()
    mention(summary().id, 'F3 is intended.')
    replyWith('', [decide('F3', 'F3 is intended.')])
    await run()
    expect(rowOf('F3').status).toBe('ignored')
    mention(summary().id, 'F3 is intended, again.')
    replyWith('', [decide('F3', 'F3 is intended, again.')])
    await run()
    expect(answerBodies().at(-1)).toContain('F3 is already ignored.')
    expect(answerBodies().at(-1)).not.toContain(REPHRASE)
    expect(rowOf('F3').status).toBe('ignored')
    push(HEAD_B)
    found = []
    claims = [{ id: 'F1', status: 'fixed', evidence: FIX_LINE }]
    await run()
    expect(rowOf('F1').status).toBe('fixed')
    mention(summary().id, 'F1 still applies.')
    replyWith('', [decide('F1', 'F1 still applies.', { action: 'reopen' })])
    await run()
    expect(rowOf('F1').status).toBe('reopened')
    expect(answerBodies().at(-1)).toContain('Reopened F1.')
  })

  it('history labels: a reviewer no_change answer reads "reviewed · nothing to report"', async () => {
    await firstReview()
    push(HEAD_B)
    noChangeReply = true
    await run()
    expect(summary().body).toContain('- Review 2 · ' + B12.slice(0, 7) + ' · reviewed · nothing to report')
  })

  it('history labels: a delta with no reviewable lines reads "no reviewable changes · not re-reviewed"', async () => {
    await firstReview()
    push(HEAD_B)
    fake.hooks.commitDiff = () => ''
    await run()
    expect(summary().body).toContain('- Review 2 · ' + B12.slice(0, 7) + ' · no reviewable changes · not re-reviewed')
  })

  it('a run with nothing new reads "no new findings" and the old and new history forms both parse', async () => {
    await firstReview()
    push(HEAD_B)
    found = []
    await run()
    expect(summary().body).toContain('- Review 2 · ' + B12.slice(0, 7) + ' · no new findings · 3 open')
    expect(parseCompactHistory('- Review 1 · a1b2c3d · 2 new · 2 open\n- Review 2 · a1b2c3d4e5f6 · 2 findings · 1 new\n- Review 3 · a1b2c3d4e5f6 · no change\n- Review x · nope')).toHaveLength(3)
  })

  it('an ignore with a disputing model answer: lead line, no disagreement, one reviewer note, undo hint, Recorded line', async () => {
    await firstReview()
    mention(summary().id, 'F3 stays, by design.')
    replyWith('I disagree with that reason. For the human reviewer: 30000 is still repeated in two places. For the human reviewer: another note.', [decide('F3', 'F3 stays, by design.')])
    await run()
    const a = answerBodies()[0]
    expect(a.startsWith('Marked F3 as ignored.\n\nFor the human reviewer: 30000 is still repeated in two places.\n\nWrong finding, or changed your mind? Mention me and say "F3 still applies".\n\n*Recorded: F3 ')).toBe(true)
    expect(a).not.toMatch(/disagree|another note/)
  })


  it('ignore by id: Recorded echo, refresh, ignored row; a rerun writes nothing', async () => {
    await firstReview()
    const q = mention(summary().id, 'F3 stays, by design.')
    replyWith('Understood.', [decide('F3', 'F3 stays, by design.')])
    const r = await run()
    expect(r.action).toBe('REPLY')
    expect(rowOf('F3')).toMatchObject({ status: 'ignored', by: 'dev', closed: 1, reason: 'F3 stays, by design.' })
    const answer = answerBodies()[0]
    expect(answer).toContain('*Recorded: F3 · Timeout is a magic number (`src/two.ts:20`) · ignored by dev · comment ' + q + ' · "F3 stays, by design."*')
    expect(answer).toContain('Mention me and say "F3 still applies".')
    expect(parseAnswerMarker(answer)).toMatchObject({ target: 'summary', through: String(q) })
    expect(summary().body).toContain('**Ignored by developers**\n\n- F3 · LOW – Timeout is a magic number')
    expect(summary().body).toContain(' · ignored by dev after review 1: "F3 stays, by design."')
    expect(summary().body).toContain('- F3: 30000 is repeated in two places.')
    expect(verifyAny(summary().body, ME)?.state).toEqual({ n: 1, commits: [HEAD12] })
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

  it('a reopened finding gets its explanation back from the notes', async () => {
    await firstReview()
    mention(summary().id, 'F3 stays, by design.')
    replyWith('Noted.', [decide('F3', 'F3 stays, by design.')])
    await run()
    expect(summary().body).not.toContain('\n  30000 is repeated in two places.')
    expect(summary().body).toContain('- F3: 30000 is repeated in two places.')
    mention(summary().id, 'F3 still applies.')
    replyWith('Reopened.', [decide('F3', 'F3 still applies.', { action: 'reopen' })])
    await run()
    expect(summary().body).toContain('#### F3 · LOW – Timeout is a magic number\n`src/two.ts:20` · found in review 1 · ' + HEAD12.slice(0, 7) + ' · reopened by dev after review 1\n\n  30000 is repeated in two places.')
    expect(summary().body).not.toContain('- F3: 30000')
  })

  it('Bitbucket summaries carry no HTML and no hidden state line', async () => {
    await firstReview()
    expect(summary().body).not.toMatch(/<\/?(details|summary)/i)
    expect(summary().body).not.toContain('[//]:')
    expect(summary().body.trimEnd().split('\n').pop()).toMatch(/^\*inline-state v2 /)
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
    expect(answerBodies()[0]).toContain('No decision was recorded for F3; it is still open.')
    expect(record().inline.compact.decisions[0]).toMatchObject({ accepted: false, reason: 'd4' })
  })

  it('a comment naming F5 but mapped to F3 is rejected', async () => {
    await firstReview()
    mention(summary().id, 'F2 stays, by design.')
    replyWith('Noted.', [decide('F3', 'F2 stays, by design.', { matched_by: 'title' })])
    await run()
    expect(rowOf('F3').status).toBe('open')
    expect(record().inline.compact.decisions[0].reason).toBe('d2')
    expect(answerBodies()[0]).toContain('A decision was not recorded because the comment does not clearly name the finding; name it by its id, e.g. "F1 is intended because …".')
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
    expect(verifyAny(summary().body, ME)?.state).toEqual({ n: 1, commits: [] })
    // The re-sign pinned the removed head as the default base, so no row lost its base.
    const kept = parseCompactBody(summary().body)
    expect(kept.state?.b).toBe(HEAD12)
    expect(kept.findings.map(f => f.base)).toEqual([HEAD12, HEAD12, HEAD12])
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

  it('a 120-finding PR lists 20, counts the other 100 and keeps that count on a delta run with no new findings', async () => {
    const many = Array.from({ length: 120 }, (_, i): F => ({ severity: 'LOW', title: `Distinct problem number ${i} here`, file: `src/f${i}.ts`, lines: '3', body: `Body ${i}.` }))
    fake.hooks.files = many.map(f => ({ path: f.file!, status: 'added' }))
    fake.hooks.diff = many.map(f => bulk(f.file!, 10)).join('')
    found = many
    await run()
    expect(rows().map(f => f.id)).toEqual(many.slice(0, 20).map((_, i) => `F${i + 1}`))
    expect(summary().body).toContain('100 more findings will be re-reported once these are addressed.')
    expect(record().inline.compact).toMatchObject({ unlisted: 100, ledger_full: true, untracked_run: 100, new: 20, cap: { limit: 20, shown: 20, parked: [], untracked: 100 } })
    push(HEAD_B)
    fake.hooks.commitDiff = () => delta('src/f0.ts', 3, 'x')
    found = []
    await run()
    expect(rows().map(f => f.id)).toEqual(many.slice(0, 20).map((_, i) => `F${i + 1}`))
    expect(summary().body).toContain('100 more findings will be re-reported once these are addressed.')
    expect(summary().body).toContain(' · 100 found but not tracked')
    expect(record().inline.compact.cap.untracked).toBe(100)
    expect(summary().body.length).toBeLessThanOrEqual(32_000)
  })

  it('700 findings: only 20 get ids, the comment stays under the limit and the rest is counted', async () => {
    Object.assign(cfg.thresholds, { maxChangedFiles: 1000, maxChangedLines: 100000 })
    const many = Array.from({ length: 700 }, (_, i): F => ({ severity: 'LOW', title: `Distinct problem number ${i} here`, file: `src/dir/sub/f${i}.ts`, lines: '3', body: `Body ${i}.` }))
    fake.hooks.files = many.map(f => ({ path: f.file!, status: 'added' }))
    fake.hooks.diff = many.map(f => bulk(f.file!, 5)).join('')
    found = many
    await run()
    const body = summary().body
    expect(body.length).toBeLessThanOrEqual(32_000)
    const parsed = parseCompactBody(body)
    expect(parsed.findings).toHaveLength(20)
    expect(parsed.ledger.ids).toBe(20)
    expect(record().inline.compact).toMatchObject({ unlisted: 680, ledger_full: true, untracked_run: 680 })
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

  it('T6/T7: the shared schemas are never touched, a threads re-review gets no add-on, and only the compact judge asks for the richer text', async () => {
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
    completeStructured.mockClear()
    await run()
    expect(record().judge_prompt_hash).not.toBe(threadsHash)
    expect(judgeCalls().every(c => c[0].includes('## COMPACT FINDING TEXT') && c[2] !== JUDGE_OUTPUT_SCHEMA)).toBe(true)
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
    expect(verifyAny(summary().body, 'uuid-1')).not.toBeNull()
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
    expect(verifyAny(summary().body, ME)?.state).toEqual({ n: 2, commits: [B12] })
    cfg.review.inlineAgentAccountId = ''
  })
})

describe('suggested fixes and bundles', () => {
  it('ENABLE_SUGGESTED_FIXES without an accepted proposal leaves the body text and draws no fix block', async () => {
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
    expect(judgeCalls().length).toBeGreaterThan(0)
    expect(judgeCalls().every(c => c[0].includes('## COMPACT FINDING TEXT'))).toBe(true)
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
    expect(summary().body.indexOf(PARTIAL_FILTER_LINE)).toBeLessThan(summary().body.indexOf('*AI-generated findings'))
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
    expect(verifyAny(summary().body, ME)?.state.n).toBeGreaterThan(0)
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

  it('300 findings: 20 are listed, the rest is only counted, no id is spent on it and the state stays valid', async () => {
    const many = Array.from({ length: 300 }, (_, i): F => ({ severity: 'LOW', title: `Distinct problem number ${i} found in the handler of this module`, file: `src/some/deeper/module/component-${i}.ts`, lines: '3', body: `A fairly long body for finding ${i} that takes room in the comment. ${'x'.repeat(60)}` }))
    fake.hooks.files = many.map(f => ({ path: f.file!, status: 'added' }))
    fake.hooks.diff = many.map(f => bulk(f.file!, 10)).join('')
    Object.assign(cfg.thresholds, { maxChangedFiles: 1000, maxChangedLines: 100000 })
    found = many
    await run()
    const body = summary().body
    expect(body.length).toBeLessThanOrEqual(32_000)
    expect(record().inline.compact.untracked_run).toBe(280)
    const listed = rows()
    expect(listed.map(f => f.id)).toEqual(Array.from({ length: 20 }, (_, i) => `F${i + 1}`))
    expect(parseCompactBody(body).ledger.ids).toBe(20)
    expect(verifyAny(body, ME)?.version).toBe(2)
    expect(body).toContain('280 more findings will be re-reported once these are addressed.')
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

describe('v1 to v2 migration', () => {
  const v1Rows = (): Finding[] => [
    { id: 'F1', k: 1, severity: 'HIGH', found: 1, status: 'open', title: POOL.title, file: 'src/one.ts', lines: '5', base: HEAD12, body: POOL.body },
    { id: 'F2', k: 2, severity: 'MEDIUM', found: 1, status: 'open', title: NULLS.title, file: 'src/two.ts', lines: '10', base: HEAD12, body: NULLS.body },
    { id: 'F3', k: 3, severity: 'LOW', found: 1, status: 'fixed', closed: 1, title: TIMEOUT.title, file: 'src/two.ts', lines: '20', base: HEAD12, evidence: 'x = 1' },
  ]
  const seed = (): void => {
    const entries = ['F8 i', 'F9 f L 1-2 src/gone.ts']
    fake.add({ body: v1Summary(v1Rows(), { n: 1, commits: [HEAD12] }, ME, { help: helpLine('mention'), ids: 9, seen: 77, entries, history: [`- Review 1 · ${HEAD12} · 2 findings · 2 new · 2 open`] }), authorIds: [ME] })
  }

  it('a same-head run rewrites a valid v1 summary once, keeping ids, seen, rows and history', async () => {
    seed()
    const r = await run()
    expect(r.action).toBe('DEDUP_SKIP')
    expect(summaries()).toHaveLength(1)
    const body = summary().body
    expect(verifyAny(body, ME)).toEqual({ state: { n: 1, commits: [HEAD12] }, version: 2 })
    const parsed = parseCompactBody(body)
    expect(parsed.findings.map(f => [f.id, f.status, f.base])).toEqual([['F1', 'open', HEAD12], ['F2', 'open', HEAD12], ['F3', 'fixed', HEAD12]])
    expect(parsed.ledger).toEqual({ ids: 9, seen: 77, dropped: 0 })
    expect(body).toContain(`- Review 1 · ${HEAD12} · 2 findings · 2 new · 2 open`)
    expect(body).not.toMatch(/inline-ledger|### Review History/)
    expect(record().inline.compact).toMatchObject({ refreshed: true, migrated: 'v1' })
    const before = writes()
    await run()
    expect(writes()).toBe(before)
  })

  it('a review on a new head converts the summary too, with ids above the old high-water mark', async () => {
    seed()
    push(HEAD_B)
    fake.hooks.commitDiff = () => delta('src/three.ts', 15, 'x')
    found = [RACE]
    await run()
    const parsed = parseCompactBody(summary().body)
    expect(parsed.version).toBe(2)
    expect(parsed.findings.map(f => f.id)).toEqual(['F1', 'F2', 'F3', 'F10'])
    expect(parsed.ledger.ids).toBe(10)
    expect(record().inline.compact.migrated).toBe('v1')
  })

  it('a v1 summary that fails its signature is salvaged and written as v2 without reusing ids', async () => {
    seed()
    fake.comments[0].body = fake.comments[0].body.replace(/sig=[0-9a-f]{16}/, 'sig=0000000000000000')
    push(HEAD_B)
    found = [RACE]
    await run()
    const parsed = parseCompactBody(summary().body)
    expect(parsed.version).toBe(2)
    expect(parsed.ledger.ids).toBeGreaterThanOrEqual(10)
    expect(record().inline).toMatchObject({ summary_check: 'tampered', compact: { salvaged: true } })
  })

  it('a v2 summary whose state contradicts its rows is treated as tampered and logged', async () => {
    await firstReview()
    const split = splitAnyState(fake.comments[0].body)!
    if (split.version !== 2) throw new Error('expected a v2 summary')
    const { sig: _sig, form, ...fields } = split.state
    fake.comments[0].body = withStateV2(split.above, { ...fields, i: 1 }, ME, form)
    push(HEAD_B)
    found = []
    await run()
    expect(record().inline.summary_check).toBe('tampered')
    expect(vi.mocked(console.log).mock.calls.some(c => String(c[0]).includes('state_invalid'))).toBe(true)
  })
})

describe('cap, parking and trims', () => {
  const filler = (n: number, severity: F['severity'], from = 0): F[] =>
    Array.from({ length: n }, (_, i): F => ({ severity, title: `Distinct filler problem number ${from + i} here`, file: `src/f${from + i}.ts`, lines: '3', body: `Filler body ${from + i}.` }))
  const world = (all: F[]): void => {
    const extra = all.filter(f => !PATHS.includes(f.file!))
    fake.hooks.files = [...FILES, ...extra.map(f => ({ path: f.file!, status: 'added' }))]
    fake.hooks.diff = DIFF + extra.map(f => bulk(f.file!, 10)).join('')
  }
  const touch = (): void => { fake.hooks.commitDiff = () => delta('src/f0.ts', 3, 'x') }
  const blockIds = (): string[] => (summary().body.match(/^#### (F\d+)/gm) ?? []).map(l => l.slice(5))

  it('a new HIGH parks the lowest open row, which keeps its id and returns when a slot frees', async () => {
    const twenty = filler(20, 'MEDIUM')
    world([...twenty, RACE])
    found = twenty
    await run()
    expect(blockIds()).toHaveLength(20)
    expect(record().inline.compact.cap).toEqual({ limit: 20, shown: 20, parked: [], untracked: 0 })
    push(HEAD_B)
    touch()
    found = [RACE]
    await run()
    expect(blockIds()[0]).toBe('F21')
    expect(blockIds()).not.toContain('F20')
    expect(summary().body).toContain('- F20 · MEDIUM – Distinct filler problem number 19 here · `src/f19.ts:3` · found in review 1 · not listed (limit 20)')
    expect(summary().body).toContain('1 more finding is listed below and will be shown once these are addressed.')
    expect(summary().body).toContain(' · 21 open (20 listed, 1 parked)')
    expect(rowOf('F20')).toMatchObject({ status: 'open', body: 'Filler body 19.' })
    expect(record().inline.compact).toMatchObject({ new: 1, unlisted: 0, cap: { shown: 20, parked: ['F20'], untracked: 0 } })
    expect(record().inline.compact.trim).toEqual({ steps: [], retired: [] })
    mention(summary().id, 'F1 stays, by design.')
    replyWith('Noted.', [decide('F1', 'F1 stays, by design.')])
    await run()
    expect(blockIds()).toContain('F20')
    expect(blockIds()).not.toContain('F1')
    expect(summary().body).toContain('  Filler body 19.')
    expect(summary().body).not.toContain('more finding')
    expect(record().inline.compact.cap).toMatchObject({ shown: 20, parked: [] })
  })

  it('a fresh finding that does not outrank the open set gets no id; a delta run replaces the count when it reports and a full re-review resets it', async () => {
    const twenty = filler(20, 'MEDIUM')
    const more = filler(2, 'MEDIUM', 20)
    world([...twenty, ...more])
    found = twenty
    await run()
    push(HEAD_B)
    touch()
    found = [more[0]]
    await run()
    expect(rows().map(f => f.id)).not.toContain('F21')
    expect(summary().body).toContain('1 more finding will be re-reported once these are addressed.')
    expect(record().inline.compact).toMatchObject({ unlisted: 1, ledger_full: true, untracked_run: 1, new: 0, cap: { untracked: 1 } })
    push(HEAD_C)
    found = [more[1]]
    await run()
    expect(summary().body).toContain('1 more finding will be re-reported once these are addressed.')
    expect(parseCompactBody(summary().body).ledger.ids).toBe(20)
    found = []
    await run('re-review')
    expect(summary().body).not.toContain('more finding')
  })

  it('a re-review that re-reports untracked findings replaces the count: 20 shown, 14 untracked, then 2 more tracked and parked', async () => {
    const all = filler(34, 'MEDIUM')
    const hot: F[] = [{ ...RACE, title: 'Hot problem one here', file: 'src/h1.ts' }, { ...RACE, title: 'Hot problem two here', file: 'src/h2.ts' }]
    world([...all, ...hot])
    found = all
    await run()
    expect(record().inline.compact.cap).toEqual({ limit: 20, shown: 20, parked: [], untracked: 14 })
    expect(summary().body).toContain('14 more findings will be re-reported once these are addressed.')
    push(HEAD_B)
    touch()
    found = [...hot, ...all.slice(20, 26)]
    await run()
    const body = summary().body
    expect(blockIds()).toHaveLength(20)
    expect(record().inline.compact).toMatchObject({ untracked_run: 6, cap: { shown: 20, parked: ['F19', 'F20'], untracked: 6 } })
    expect(body).toContain('8 more findings (2 listed below; 6 will be re-reported once these are addressed).')
    expect(body).toContain(' · 22 open (20 listed, 2 parked) · 6 found but not tracked')
    expect(parseCompactBody(body).hidden).toBe(8)
    push(HEAD_C)
    found = []
    await run()
    expect(summary().body).toContain('8 more findings (2 listed below; 6 will be re-reported once these are addressed).')
  })

  it('a reopen can push the open set past 20 and the newest lowest row is parked', async () => {
    const lows = filler(19, 'LOW')
    const extra = filler(1, 'LOW', 19)
    world([POOL, ...lows, ...extra])
    found = [POOL, ...lows]
    await run()
    push(HEAD_B)
    found = extra
    claims = [{ id: 'F1', status: 'fixed', evidence: FIX_LINE }]
    await run()
    expect(rowOf('F1').status).toBe('fixed')
    expect(rowOf('F21').status).toBe('open')
    push(HEAD_C)
    fake.hooks.commitDiff = () => delta('src/f0.ts', 3, 'x')
    claims = []
    found = [POOL]
    await run()
    expect(rowOf('F1')).toMatchObject({ status: 'reopened', closed: 3 })
    expect(blockIds()[0]).toBe('F1')
    expect(record().inline.compact.cap.parked).toEqual(['F21'])
    expect(rowOf('F21').status).toBe('open')
    expect(summary().body).toContain('1 more finding is listed below and will be shown once these are addressed.')
  })

  it('a v1 summary with 25 open rows is rewritten as v2 with 20 shown and 5 parked, ids unchanged', async () => {
    const rows25 = Array.from({ length: 25 }, (_, i): Finding => ({ id: `F${i + 1}`, k: i + 1, severity: 'LOW', found: 1, status: 'open', title: `Old problem number ${i}`, file: 'src/one.ts', lines: '5', base: HEAD12, body: `Old body ${i}.` }))
    fake.add({ body: v1Summary(rows25, { n: 1, commits: [HEAD12] }, ME, { help: helpLine('mention'), ids: 25, seen: 0, entries: [], history: [`- Review 1 · ${HEAD12} · 25 findings · 25 new · 25 open`] }), authorIds: [ME] })
    const r = await run()
    expect(r.action).toBe('DEDUP_SKIP')
    expect(blockIds()).toHaveLength(20)
    expect(summary().body).toContain('5 more findings are listed below and will be shown once these are addressed.')
    expect(rows().map(f => f.id)).toEqual(rows25.map(f => f.id))
    expect(record().inline.compact).toMatchObject({ migrated: 'v1', refreshed: true, cap: { shown: 20, parked: ['F21', 'F22', 'F23', 'F24', 'F25'], untracked: 0 } })
    expect(rowOf('F25')).toMatchObject({ status: 'open', body: 'Old body 24.' })
  })

  it('a comment over the limit trims and records the steps, and the next run reads the trimmed text', async () => {
    const long = filler(20, 'LOW').map((f, i): F => ({ ...f, file: `src/${'d'.repeat(1100)}/f${i}.ts`, body: `Lead sentence ${i}. ${'x'.repeat(470)}` }))
    world(long)
    found = long
    await run()
    const rec = record().inline.compact
    expect(summary().body.length).toBeLessThanOrEqual(32_000)
    expect(rec.trim.steps).toEqual([7])
    expect(rows().some(f => f.body === 'Lead sentence 19.')).toBe(true)
    expect(rows()).toHaveLength(20)
  })
})

describe('fixed across files', () => {
  const XF = 'if (!isStaffApiUrl(req.url)) {'
  const crossClaims = (file = 'src/three.ts') => { claims = [{ id: 'F1', status: 'fixed', evidence: FIX_LINE, evidence_file: file }, { id: 'F2', status: 'still_open', evidence: '', evidence_file: '' }] }
  const reviewerCalls = () => completeStructured.mock.calls.filter(c => c[2]?.properties?.prior_status)
  const claimsFixture = async (): Promise<void> => {
    await firstReview()
    push(HEAD_B)
    fake.hooks.commitDiff = () => delta('src/three.ts', 15, FIX_LINE)
    found = []
    crossClaims()
  }

  it('setting on: a fix in another file closes the row after the gates and one claims-only call that sees both files', async () => {
    cfg.review.compactCrossFileFixes = true
    await claimsFixture()
    await run()
    expect(rowOf('F1')).toMatchObject({ status: 'fixed', closed: 2, evidence: `three.ts: ${FIX_LINE}` })
    expect(summary().body).toContain(` · fixed in review 2: \`three.ts: ${FIX_LINE}\``)
    expect(rowOf('F2').status).toBe('open')
    expect(record().inline.compact.fixed_claims).toEqual([{ id: 'F1', accepted: true, reason: 'ok', evidence_file: 'src/three.ts' }])
    expect(record().inline.compact.cross_file_fixes).toBe(true)
    const [reviewer] = reviewerCalls()
    expect(reviewer[0].endsWith(PRIOR_STATUS_ADDON_CROSS_FILE)).toBe(true)
    expect(reviewer[2].properties.prior_status.items.required).toContain('evidence_file')
    expect(confirmOnlyCalls()).toHaveLength(1)
    const [system, user] = confirmOnlyCalls()[0]
    expect(system.endsWith(JUDGE_CROSS_FILE_CLAIMS)).toBe(true)
    expect(user).toContain('diff --git a/src/one.ts b/src/one.ts')
    expect(user).toContain('diff --git a/src/three.ts b/src/three.ts')
    expect(user).toContain('(where the reviewer says the fix is):')
    expect(user).toContain('No changes since that commit in src/one.ts.')
    expect(user).toContain('Current code at the finding (unchanged since that commit)')
  })

  it('setting off with the same claim still sent: g2 as today, no evidence_file anywhere, request equal to today\'s', async () => {
    await claimsFixture()
    await run()
    expect(rowOf('F1').status).toBe('open')
    expect(record().inline.compact.fixed_claims).toEqual([{ id: 'F1', accepted: false, reason: 'g2', window: 'delta', widen: { status: 'same_window', found: HEAD12, delta_reason: 'g2' } }])
    expect(record().inline.compact).not.toHaveProperty('cross_file_fixes')
    const [reviewer] = reviewerCalls()
    expect(reviewer[0].endsWith(PRIOR_STATUS_ADDON)).toBe(true)
    expect(reviewer[0]).not.toContain('evidence_file')
    expect(reviewer[2]).toEqual(reviewOutputSchema(false, ['F1', 'F2', 'F3']))
    expect(confirmOnlyCalls()).toHaveLength(0)
  })

  it('setting off, a same-file claim: the claims-only system prompt and the block are today\'s', async () => {
    await firstReview()
    push(HEAD_B)
    found = []
    claims = [{ id: 'F1', status: 'fixed', evidence: FIX_LINE }, { id: 'F2', status: 'still_open', evidence: '' }]
    await run()
    const [system, user] = confirmOnlyCalls()[0]
    expect(system.endsWith(JUDGE_FIXED_CLAIMS)).toBe(true)
    expect(system).not.toContain('CROSS-FILE')
    expect(user).not.toContain('where the reviewer says the fix is')
    expect(user).toContain("Reviewer's evidence (a changed line): ")
  })

  it('setting on, a same-file claim with an empty evidence_file: today\'s close, no file prefix, no cross-file rule', async () => {
    cfg.review.compactCrossFileFixes = true
    await firstReview()
    push(HEAD_B)
    found = []
    claims = [{ id: 'F1', status: 'fixed', evidence: FIX_LINE, evidence_file: '' }, { id: 'F2', status: 'still_open', evidence: '', evidence_file: '' }]
    await run()
    expect(rowOf('F1')).toMatchObject({ status: 'fixed', evidence: FIX_LINE })
    expect(record().inline.compact.fixed_claims).toEqual([{ id: 'F1', accepted: true, reason: 'ok' }])
    expect(confirmOnlyCalls()[0][0]).not.toContain('CROSS-FILE')
  })

  it('judge unsure or not_fixed on a cross-file claim keeps the row open and logs the file', async () => {
    cfg.review.compactCrossFileFixes = true
    for (const [verdict, reason] of [['unsure', 'judge_unsure'], ['not_fixed', 'judge_not_fixed']] as const) {
      resetWorld()
      cfg.review.compactCrossFileFixes = true
      await claimsFixture()
      verdicts = { F1: verdict }
      await run()
      expect(rowOf('F1').status).toBe('open')
      expect(record().inline.compact.fixed_claims).toEqual([{ id: 'F1', accepted: false, reason, evidence_file: 'src/three.ts' }])
    }
  })

  it('an unresolvable evidence_file is g2 and keeps the raw value in the record', async () => {
    cfg.review.compactCrossFileFixes = true
    await claimsFixture()
    crossClaims('src/nowhere.ts')
    await run()
    expect(record().inline.compact.fixed_claims).toEqual([{ id: 'F1', accepted: false, reason: 'g2', evidence_file: 'src/nowhere.ts' }])
    expect(confirmOnlyCalls()).toHaveLength(0)
  })

  it('a comment as evidence in another file is g3 with detail comment, nobody is asked', async () => {
    cfg.review.compactCrossFileFixes = true
    await firstReview()
    push(HEAD_B)
    fake.hooks.commitDiff = () => delta('src/three.ts', 15, '// fixed by the interceptor now')
    found = []
    claims = [{ id: 'F1', status: 'fixed', evidence: '// fixed by the interceptor now', evidence_file: 'src/three.ts' }, { id: 'F2', status: 'still_open', evidence: '', evidence_file: '' }]
    await run()
    expect(record().inline.compact.fixed_claims).toEqual([{ id: 'F1', accepted: false, reason: 'g3', evidence_file: 'src/three.ts', detail: 'comment' }])
    expect(confirmOnlyCalls()).toHaveLength(0)
  })

  it('with candidates the main judge carries the claim and the cross-file rule, and no claims-only call follows', async () => {
    cfg.review.compactCrossFileFixes = true
    await claimsFixture()
    found = [RACE]
    await run()
    const piggy = completeStructured.mock.calls.filter(c => c[2]?.properties?.decisions && c[2].properties.fixed_confirmations)
    expect(piggy).toHaveLength(1)
    expect(piggy[0][0]).toContain(JUDGE_CROSS_FILE_CLAIMS)
    expect(piggy[0][1]).toContain('(where the reviewer says the fix is):')
    expect(confirmOnlyCalls()).toHaveLength(0)
    expect(rowOf('F1').status).toBe('fixed')
  })

  it('setting on, a same-file claim naming its own file: the judged claim keeps evidence_file in the record', async () => {
    cfg.review.compactCrossFileFixes = true
    await firstReview()
    push(HEAD_B)
    found = []
    claims = [{ id: 'F1', status: 'fixed', evidence: FIX_LINE, evidence_file: 'src/one.ts' }, { id: 'F2', status: 'still_open', evidence: '', evidence_file: '' }]
    await run()
    expect(rowOf('F1')).toMatchObject({ status: 'fixed', evidence: FIX_LINE })
    expect(record().inline.compact.fixed_claims).toEqual([{ id: 'F1', accepted: true, reason: 'ok', evidence_file: 'src/one.ts' }])
    expect(confirmOnlyCalls()[0][0]).not.toContain('CROSS-FILE')
  })

  describe('bundles', () => {
    const files = (system: string): string[] => (system.match(/the diff contains only: (.*?)\. Review only/)?.[1] ?? '').split(', ')
    let askedFor: string[][] = []
    let rowAlso: F[] = []
    // A bundle reviewer can only claim an id its request lists, and cites evidence from its own delta.
    const bundleMock = (claimFor: (bundleFiles: string[], id: string) => { status: 'fixed' | 'still_open'; evidence: string; evidence_file?: string }) => {
      const original = completeStructured.getMockImplementation()!
      completeStructured.mockImplementation(async (system: string, user: unknown, schema: any, opts: unknown) => {
        if (schema?.properties?.summary && system.includes('## BUNDLED REVIEW')) {
          const own = files(system)
          const listed: string[] | undefined = schema.properties.prior_status?.items?.properties?.id?.enum
          askedFor.push(listed ?? [])
          const status = listed ? listed.map(id => ({ id, ...claimFor(own, id) })) : undefined
          return { object: { ...object([...found, ...rowAlso].filter(f => own.includes(f.file!))), ...(status ? { prior_status: status } : {}) }, usage: plain }
        }
        return original(system, user, schema, opts)
      })
    }
    const bundleReviewers = () => completeStructured.mock.calls.filter(c => c[2]?.properties?.summary && String(c[0]).includes('## BUNDLED REVIEW'))
    const setup = async (): Promise<void> => {
      cfg.review.bundledReview = true
      cfg.anthropic.maxInputTokens = 2600
      fake.hooks.diff = PATHS.map(p => bulk(p, 120)).join('')
      found = [POOL, NULLS]
      await run()
      push(HEAD_B)
      fake.hooks.commitDiff = () => delta('src/three.ts', 80, FIX_LINE)
      found = []
      rowAlso = []
      askedFor = []
      completeStructured.mockClear()
    }
    const fixedHere = (bundleFiles: string[], id: string) => (id === 'F1' && bundleFiles.includes('src/three.ts') ? { status: 'fixed' as const, evidence: FIX_LINE, evidence_file: 'src/three.ts' } : { status: 'still_open' as const, evidence: '', evidence_file: '' })

    it('setting on: every bundle is asked about every open row, the claim is gated after all bundles and one claims-only call carries both files', async () => {
      cfg.review.compactCrossFileFixes = true
      await setup()
      bundleMock(fixedHere)
      await run()
      const calls = bundleReviewers()
      expect(calls.length).toBeGreaterThan(1)
      for (const c of calls) {
        expect(c[1]).toContain('[F1] HIGH · src/one.ts:5')
        expect(c[2].properties.prior_status.items.properties.id.enum).toContain('F1')
      }
      const withEvidence = calls.find(c => files(c[0]).includes('src/three.ts'))!
      expect(withEvidence[1].split('## Changes Since Your Last Review')[1]).not.toContain('src/one.ts')
      expect(completeStructured.mock.calls.filter(c => c[2]?.properties?.decisions && c[2].properties.fixed_confirmations)).toHaveLength(0)
      expect(confirmOnlyCalls()).toHaveLength(1)
      expect(confirmOnlyCalls()[0][1]).toContain('diff --git a/src/one.ts b/src/one.ts')
      expect(confirmOnlyCalls()[0][1]).toContain('diff --git a/src/three.ts b/src/three.ts')
      expect(rowOf('F1')).toMatchObject({ status: 'fixed', evidence: `three.ts: ${FIX_LINE}` })
    })

    it('setting off: the other bundle is not asked about F1, and nothing is claimed', async () => {
      await setup()
      bundleMock(fixedHere)
      await run()
      const withEvidence = bundleReviewers().find(c => files(c[0]).includes('src/three.ts'))!
      expect(withEvidence[1]).not.toContain('[F1]')
      expect(withEvidence[2].properties.prior_status?.items.properties.id.enum ?? []).not.toContain('F1')
      expect(rowOf('F1').status).toBe('open')
    })

    it('the PR-wide still_open count is the sum over each bundle own rows, setting on or off', async () => {
      for (const on of [false, true]) {
        resetWorld()
        cfg.review.compactCrossFileFixes = on
        await setup()
        const original = completeStructured.getMockImplementation()!
        completeStructured.mockImplementation(async (system: string, user: unknown, schema: any, opts: unknown) => {
          const r = await original(system, user, schema, opts)
          const listed: string[] | undefined = schema?.properties?.prior_status?.items?.properties?.id?.enum
          if (system.includes('## BUNDLED REVIEW') && r.object.summary) {
            return { ...r, object: { ...r.object, delta_stats: { resolved: 0, still_open: listed?.length ?? 0, new_findings: 0 }, ...(listed ? { prior_status: listed.map(id => ({ id, status: 'still_open', evidence: '', evidence_file: '' })) } : {}) } }
          }
          return r
        })
        await run()
        expect(record().delta.still_open, `setting ${on}`).toBe(2)
      }
    })

    it('G4 across bundles: the row file\'s bundle re-reports F1 while the other claims it fixed, so it stays open', async () => {
      cfg.review.compactCrossFileFixes = true
      await setup()
      rowAlso = [POOL]
      bundleMock(fixedHere)
      await run()
      expect(rowOf('F1').status).toBe('open')
      expect(record().inline.compact.fixed_claims).toEqual([{ id: 'F1', accepted: false, reason: 'g4', evidence_file: 'src/three.ts' }])
    })

    it('G4 across bundles: a re-report the judge dropped still blocks the other bundle claim', async () => {
      cfg.review.compactCrossFileFixes = true
      await setup()
      rowAlso = [POOL]
      bundleMock(fixedHere)
      const inner = completeStructured.getMockImplementation()!
      completeStructured.mockImplementation(async (system: string, user: unknown, schema: any, opts: unknown) => {
        const r = await inner(system, user, schema, opts)
        if (schema?.properties?.decisions?.items?.properties?.reason_category) {
          return { ...r, object: { ...r.object, decisions: r.object.decisions.map((d: object) => ({ ...d, reason_category: 'incorrect', score: 1 })) } }
        }
        return r
      })
      await run()
      expect(rowOf('F1').status).toBe('open')
      expect(record().inline.compact.fixed_claims).toEqual([{ id: 'F1', accepted: false, reason: 'g4', evidence_file: 'src/three.ts' }])
    })

    it('the PR-wide still_open count never drops below what the bundles own rows report', async () => {
      cfg.review.compactCrossFileFixes = true
      await setup()
      const original = completeStructured.getMockImplementation()!
      completeStructured.mockImplementation(async (system: string, user: unknown, schema: any, opts: unknown) => {
        const r = await original(system, user, schema, opts)
        const listed: string[] | undefined = schema?.properties?.prior_status?.items?.properties?.id?.enum
        if (system.includes('## BUNDLED REVIEW') && r.object.summary && listed) {
          // A reviewer that counts only its own file's rows would report 1 here while listing both.
          return { ...r, object: { ...r.object, delta_stats: { resolved: 0, still_open: 0, new_findings: 0 }, prior_status: listed.map(id => ({ id, status: 'still_open', evidence: '', evidence_file: '' })) } }
        }
        return r
      })
      await run()
      expect(record().delta.still_open).toBe(2)
    })

    it('conflicting bundles: still_open from one and fixed from the other is gated and judged; unsure keeps it open', async () => {
      cfg.review.compactCrossFileFixes = true
      await setup()
      bundleMock(fixedHere)
      verdicts = { F1: 'unsure' }
      await run()
      expect(rowOf('F1').status).toBe('open')
      expect(record().inline.compact.fixed_claims).toEqual([{ id: 'F1', accepted: false, reason: 'judge_unsure', evidence_file: 'src/three.ts' }])
    })
  })
})

describe('answers against a summary that may not land', () => {
  const answerBodies = (): string[] => answers().map(a => a.body)
  const FIXED_TEXT = 'F1 was fixed in review 2.'
  const NOTE = 'the status of F1 from review 2 is not recorded yet'

  const confirmedFixWithQuestion = async (): Promise<void> => {
    await firstReview()
    push(HEAD_B)
    found = []
    claims = [{ id: 'F1', status: 'fixed', evidence: FIX_LINE }]
    mention(summary().id, 'why is F2 still open?')
    reply = (schema: any) => ({ through: schema.properties.through.enum.at(-1), text: FIXED_TEXT, decisions: [] })
  }

  it('a decision whose answer posted but whose summary edit was refused is folded by the next run, with no second answer', async () => {
    await firstReview()
    push(HEAD_B)
    found = []
    mention(summary().id, 'F3 is by design.')
    replyWith('Noted.', [decide('F3', 'F3 is by design.')])
    const prior = fake.counts.edit
    fake.hooks.failEdit = n => (n === prior + 1 ? httpErr(400) : undefined)
    await run().catch(() => undefined)
    expect(answerBodies()).toHaveLength(1)
    expect(answerBodies()[0]).toContain('Marked F3 as ignored.')
    expect(answerBodies()[0]).not.toContain('not recorded yet')
    expect(rowOf('F3').status).toBe('open')
    fake.hooks.failEdit = undefined
    await run()
    expect(rowOf('F3')).toMatchObject({ status: 'ignored' })
    expect(answerBodies()).toHaveLength(1)
  })

  it('a fixed status named in the answer is marked as not recorded when the head moves after the answer posts', async () => {
    await confirmedFixWithQuestion()
    fake.hooks.onCreate = kind => { if (kind === 'reply') push(HEAD_C) }
    const prior = fake.counts.edit
    await run()
    expect(fake.counts.edit - prior).toBe(1)
    expect(answerBodies()[0]).toContain(FIXED_TEXT)
    expect(answerBodies()[0]).toContain(NOTE)
    expect(parseAnswerMarker(answerBodies()[0])).toMatchObject({ target: 'summary' })
    expect(answerBodies()[0].trimEnd().split('\n').pop()).toMatch(/^\*Answer on summary \| through \d+/)
    expect(record().inline.compact).toMatchObject({ answer_corrected: 'edited', reply_guard: { provisional: ['F1'] } })
    expect(rowOf('F1').status).toBe('open')
  })

  it('a no-op statement about a status this review set is corrected when the summary does not land', async () => {
    await confirmedFixWithQuestion()
    mention(summary().id, 'F1 is by design.')
    replyWith('', [decide('F1', 'F1 is by design.')])
    fake.hooks.onCreate = kind => { if (kind === 'reply') push(HEAD_C) }
    await run()
    expect(answerBodies()[0]).toContain('F1 is already marked fixed (review 2), so there is nothing to ignore.')
    expect(answerBodies()[0]).toContain(NOTE)
    expect(record().inline.compact.answer_corrected).toBe('edited')
  })

  it('the outcome-only fallback keeps its correction when the summary does not land', async () => {
    await confirmedFixWithQuestion()
    mention(summary().id, 'F1 is by design.')
    replyWith('', [decide('F1', 'something never written')])
    fake.hooks.onCreate = kind => { if (kind === 'reply') push(HEAD_C) }
    await run()
    expect(answerBodies()[0]).toContain('No decision was recorded for F1')
    expect(answerBodies()[0]).toContain(NOTE)
    expect(record().inline.compact.answer_corrected).toBe('edited')
  })

  it('a correction edit that fails is recorded and does not change the outcome', async () => {
    await confirmedFixWithQuestion()
    fake.hooks.onCreate = kind => { if (kind === 'reply') push(HEAD_C) }
    const prior = fake.counts.edit
    fake.hooks.failEdit = n => (n === prior + 1 ? httpErr(400) : undefined)
    await run()
    expect(answerBodies()[0]).not.toContain(NOTE)
    expect(record().inline.outcome).toBe('head_moved_partial')
    expect(record().inline.compact.answer_corrected).toBe('failed')
  })

  it('a summary write that lands leaves the answer alone and records no correction', async () => {
    await confirmedFixWithQuestion()
    const prior = fake.counts.edit
    await run()
    expect(answerBodies()[0]).toContain(FIXED_TEXT)
    expect(answerBodies()[0]).not.toContain(NOTE)
    expect(fake.counts.edit - prior).toBe(1)
    expect(record().inline.compact.answer_corrected).toBeUndefined()
    expect(rowOf('F1').status).toBe('fixed')
  })

  it('an unknown outcome of the summary edit leaves the answer alone', async () => {
    await confirmedFixWithQuestion()
    fake.hooks.failEdit = () => httpErr(500)
    await run().catch(() => undefined)
    expect(answerBodies()[0]).not.toContain(NOTE)
  })

  it('a withdraw claim is replaced by the real state in the posted answer, and the reply guard is recorded', async () => {
    await firstReview()
    mention(summary().id, 'were findings fixed?')
    reply = (schema: any) => ({ through: schema.properties.through.enum.at(-1), text: 'F2 is addressed here, so I withdraw it. The null check is still missing.', decisions: [] })
    await run()
    const a = answerBodies()[0]
    expect(a).not.toMatch(/withdr/i)
    expect(a).toContain('The null check is still missing.')
    expect(a).toContain('F2 is still open. An open finding closes when a later review confirms a fix, or when you mention me with one plain sentence such as "F2 is intended because …".')
    expect(record().inline.compact.reply_guard).toMatchObject({ stripped: [{ ids: ['F2'], claim: 'withdrawn', action: true }], state_ids: ['F2'], outcome: [] })
  })
})

describe('since-found re-check of fixed claims', () => {
  const SAVE = 'await save(user)'
  const AUTH = 'await authorize(user)'
  const lines = (over: Record<number, string> = {}, n = 40): string => `${Array.from({ length: n }, (_, i) => over[i + 1] ?? `const one_${i + 1} = ${i + 1}`).join('\n')}\n`
  const SWAP_DELTA = ['diff --git a/src/one.ts b/src/one.ts', 'index 1111111..2222222 100644', '--- a/src/one.ts', '+++ b/src/one.ts', '@@ -5,2 +5,2 @@', `-${SAVE}`, ` ${AUTH}`, `+${SAVE}`, ''].join('\n')
  const OTHER_DELTA = delta('src/three.ts', 15, 'const unrelated = compute()')
  const contents: Record<string, string> = {}
  const raw = (): any => fake.raw
  const ancestor = (): ReturnType<typeof vi.fn> => raw().ancestorCommit
  const fetches = (): number => raw().getFileContentOptional.mock.calls.length
  const logged = (text: string): boolean => vi.mocked(console.log).mock.calls.some(c => String(c[0]).includes(text))
  const sinceFoundCalls = () => confirmOnlyCalls().filter(c => String(c[1]).includes('Changes since the finding was raised'))
  const widenOf = (id = 'F1') => record().inline.compact.fixed_claims.find((c: { id: string }) => c.id === id)

  const stub = (): void => {
    raw().ancestorCommit = vi.fn(async () => HEAD)
    raw().getFileContentOptional = vi.fn(async (path: string, ref: string) => {
      const c = contents[`${path}@${ref}`]
      if (c === undefined) throw httpErr(404)
      return c
    })
  }
  const swap = (): void => {
    contents[`src/one.ts@${HEAD}`] = lines({ 5: SAVE, 6: AUTH })
    contents[`src/one.ts@${HEAD_C}`] = lines({ 5: AUTH, 6: SAVE })
  }
  const toThird = async (): Promise<void> => {
    stub()
    swap()
    await firstReview()
    push(HEAD_B)
    fake.hooks.commitDiff = () => SWAP_DELTA
    claims = [{ id: 'F1', status: 'still_open', evidence: '' }]
    await run()
    push(HEAD_C)
    fake.hooks.commitDiff = base => (base === B12 ? OTHER_DELTA : SWAP_DELTA)
    completeStructured.mockClear()
    found = []
    claims = [{ id: 'F1', status: 'fixed', evidence: SAVE }]
  }
  beforeEach(() => { for (const k of Object.keys(contents)) delete contents[k] })

  it('the prod two-line swap: F1 stays open in review 2 and is closed in review 3 by the found..head window', async () => {
    await toThird()
    await run()
    expect(rowOf('F1')).toMatchObject({ status: 'fixed', closed: 3, evidence: SAVE, opened: HEAD12 })
    expect(ancestor().mock.calls).toEqual([[HEAD12, HEAD_C], [B12, HEAD_C]])
    expect(raw().getFileContentOptional.mock.calls).toEqual([['src/one.ts', HEAD], ['src/one.ts', HEAD_C]])
    expect(raw().getFileContent).not.toHaveBeenCalled()
    expect(confirmOnlyCalls()).toHaveLength(1)
    const [system, user, schema] = confirmOnlyCalls()[0]
    expect(system.endsWith(JUDGE_CROSS_FILE_CLAIMS)).toBe(false)
    expect(user).toContain('## Fixed Claims to Confirm')
    expect(user).toContain(`Changes since the finding was raised (${HEAD12.slice(0, 7)}..${C12.slice(0, 7)}):`)
    expect(user).toContain(`6 ${SAVE}`)
    expect(schema.properties.fixed_confirmations.items.properties.id.enum).toEqual(['F1'])
    const c = record().inline.compact
    expect(c.fixed_claims).toEqual([{ id: 'F1', accepted: true, reason: 'ok', window: 'since_found', widen: { status: 'ok', found: HEAD12, delta_reason: 'g2' } }])
    expect(c.fixed_widen).toEqual({ eligible: 1, tried: 1, gate_ok: 1, confirmed: 1, capped: 0 })
    expect(c.fixed_confirm_since_found).toMatchObject({ status: 'succeeded', model: 'claude-haiku-5-5', claims: 1, tokens: { input: 100, output: 50 } })
    expect(c).not.toHaveProperty('fixed_confirm')
    expect(c.rows).toEqual({ open: 2, fixed: 1, ignored: 0 })
    expect(logged(`Fixed claim F1: not in the delta (g2) - since-found ${HEAD12.slice(0, 7)}..${C12.slice(0, 7)} in src/one.ts: ok`)).toBe(true)
  })

  it('the closed row costs the history and the ledger exactly what a delta close does', async () => {
    await toThird()
    await run()
    const body = summary().body
    expect(body).toContain(`- Review 3 · ${C12.slice(0, 7)} · no new findings · 1 fixed · 2 open`)
    expect(body).toContain(' i=3 ')
    expect(body).toContain(` · fixed in review 3: \`${SAVE}\``)
    expect(verifyAny(body, ME)).not.toBeNull()
  })

  it('a compliant still_open costs nothing: no claim, no fetch, no second call', async () => {
    await toThird()
    claims = [{ id: 'F1', status: 'still_open', evidence: '' }]
    await run()
    expect(ancestor()).not.toHaveBeenCalled()
    expect(fetches()).toBe(0)
    expect(confirmOnlyCalls()).toHaveLength(0)
    expect(rowOf('F1').status).toBe('open')
    expect(record().inline.compact.fixed_claims).toEqual([])
    expect(record().inline.compact).not.toHaveProperty('fixed_widen')
  })

  it('a later review that claims the closed row again makes no claim of its own and the state verifies', async () => {
    await toThird()
    await run()
    push('d'.repeat(12) + '0'.repeat(28))
    fake.hooks.commitDiff = () => OTHER_DELTA
    ancestor().mockClear()
    await run()
    expect(ancestor()).not.toHaveBeenCalled()
    expect(rowOf('F1').status).toBe('fixed')
    expect(record().inline.compact.fixed_claims).toEqual([])
    expect(verifyAny(summary().body, ME)).not.toBeNull()
  })

  it('a 30-line replacement around the finding fails closed with ambiguous_map', async () => {
    await toThird()
    contents[`src/one.ts@${HEAD_C}`] = lines(Object.fromEntries(Array.from({ length: 30 }, (_, i) => [i + 5, `const replaced_${i} = fresh(${i})`])), 60)
    contents[`src/one.ts@${HEAD}`] = lines({}, 60)
    claims = [{ id: 'F1', status: 'fixed', evidence: 'const replaced_2 = fresh(2)' }]
    await run()
    expect(rowOf('F1').status).toBe('open')
    expect(widenOf()).toEqual({ id: 'F1', accepted: false, reason: 'g2', window: 'delta', widen: { status: 'ambiguous_map', found: HEAD12, delta_reason: 'g2' } })
    expect(confirmOnlyCalls()).toHaveLength(0)
  })

  describe('statuses that end before a second call', () => {
    const outcome = async (setup: () => void | Promise<void>, status: string, fetched = 0, found: string | null = HEAD12): Promise<void> => {
      await toThird()
      await setup()
      await run()
      expect(rowOf('F1').status).toBe('open')
      expect(widenOf()).toEqual({ id: 'F1', accepted: false, reason: 'g2', window: 'delta', widen: { status, ...(found ? { found } : {}), delta_reason: 'g2' } })
      expect(confirmOnlyCalls()).toHaveLength(0)
      expect(record().inline.compact).not.toHaveProperty('fixed_confirm_since_found')
      expect(fetches()).toBe(fetched)
    }

    it('found_unreachable: the found commit is not an ancestor, so no content is read', async () => {
      await outcome(() => { ancestor().mockResolvedValue(null) }, 'found_unreachable')
    })

    it('fetch_failed on the ancestry check and on a content read, and the run goes on', async () => {
      await outcome(() => { ancestor().mockRejectedValue(httpErr(500)) }, 'fetch_failed')
      expect(logged('in src/one.ts: fetch_failed (HTTP 500)')).toBe(true)
      expect(record().inline.outcome).toBe('written')
      resetWorld()
      await outcome(() => { raw().getFileContentOptional.mockImplementation(async () => { throw httpErr(503) }) }, 'fetch_failed', 1)
    })

    it('no_file_at_found and no_file_at_head on a 404', async () => {
      await outcome(() => { delete contents[`src/one.ts@${HEAD}`] }, 'no_file_at_found', 1)
      resetWorld()
      await outcome(() => { delete contents[`src/one.ts@${HEAD_C}`] }, 'no_file_at_head', 2)
    })

    it('too_large and binary content is never diffed', async () => {
      await outcome(() => { contents[`src/one.ts@${HEAD_C}`] = 'x'.repeat(400_001) }, 'too_large', 2)
      resetWorld()
      await outcome(() => { contents[`src/one.ts@${HEAD_C}`] = `a\0b\n${lines({ 5: AUTH, 6: SAVE })}` }, 'binary', 2)
    })

    it('too_large: a rewrite too big to diff within the bound is never gated', async () => {
      const big = (tag: string): string => `${Array.from({ length: 6000 }, (_, i) => `${tag} line ${i}`).join('\n')}\n`
      await outcome(() => { contents[`src/one.ts@${HEAD}`] = big('old'); contents[`src/one.ts@${HEAD_C}`] = big('new') }, 'too_large', 2)
    })

    it('a reverted file has no patch left to gate', async () => {
      await outcome(() => { contents[`src/one.ts@${HEAD_C}`] = contents[`src/one.ts@${HEAD}`] }, 'g2', 2)
    })

    it('a file edited elsewhere but not at the quote is g3', async () => {
      await outcome(() => { contents[`src/one.ts@${HEAD_C}`] = lines({ 5: SAVE, 6: AUTH, 30: 'const far = away()' }) }, 'g3', 2)
    })

    it('not_present when the quote was removed but is still there within three lines', async () => {
      await outcome(() => {
        contents[`src/one.ts@${HEAD}`] = lines({ 5: SAVE, 7: SAVE })
        contents[`src/one.ts@${HEAD_C}`] = lines({ 7: SAVE })
        claims = [{ id: 'F1', status: 'fixed', evidence: SAVE }]
      }, 'not_present', 2)
    })

    it('no_judge: without a judge model nothing is fetched', async () => {
      await outcome(() => { cfg.judge.model = '' }, 'no_judge')
    })

    it('unsupported: an adapter without ancestorCommit', async () => {
      await outcome(() => { delete raw().ancestorCommit }, 'unsupported')
    })

    it('excluded: the row file now matches the delta exclusion patterns', async () => {
      try {
        await outcome(() => { cfg.diffExcludePatterns = ['one.ts'] }, 'excluded')
      } finally {
        cfg.diffExcludePatterns = []
      }
    })

    it('no_found_commit: a summary row without its found commit', async () => {
      await outcome(() => {
        const split = splitAnyState(fake.comments[0].body)!
        if (split.version !== 2) throw new Error('expected v2')
        const { sig: _sig, form, o: _o, ...fields } = split.state
        fake.comments[0].body = withStateV2(split.above, fields, ME, form)
      }, 'no_found_commit', 0, null)
    })

    it('same_window: the found commit is the delta base', async () => {
      stub()
      swap()
      await firstReview()
      push(HEAD_B)
      fake.hooks.commitDiff = () => OTHER_DELTA
      found = []
      claims = [{ id: 'F1', status: 'fixed', evidence: SAVE }]
      await run()
      expect(widenOf()).toEqual({ id: 'F1', accepted: false, reason: 'g2', window: 'delta', widen: { status: 'same_window', found: HEAD12, delta_reason: 'g2' } })
      expect(ancestor()).not.toHaveBeenCalled()
      expect(fetches()).toBe(0)
    })

    it('cross_file: evidence in another file of the delta that does not hold the quote', async () => {
      await toThird()
      cfg.review.compactCrossFileFixes = true
      claims = [{ id: 'F1', status: 'fixed', evidence: 'const nothing = here(1)', evidence_file: 'src/three.ts' }]
      await run()
      expect(widenOf()).toEqual({ id: 'F1', accepted: false, reason: 'g3', evidence_file: 'src/three.ts', window: 'delta', widen: { status: 'cross_file', found: HEAD12, delta_reason: 'g3' } })
      expect(ancestor()).not.toHaveBeenCalled()
      expect(fetches()).toBe(0)
    })

    it('G1: a forced re-review gates no claim, so nothing is widened', async () => {
      await toThird()
      await run('re-review')
      expect(ancestor()).not.toHaveBeenCalled()
      expect(fetches()).toBe(0)
      expect(rowOf('F1').status).toBe('open')
      expect(record().inline.compact).not.toHaveProperty('fixed_widen')
    })

    it('not_open: a row whose file the delta deleted is closed as code removed before any widening', async () => {
      await toThird()
      found = [RACE]
      fake.hooks.commitDiff = base => (base === B12 ? ['diff --git a/src/one.ts b/src/one.ts', 'deleted file mode 100644', 'index 1111111..0000000', '--- a/src/one.ts', '+++ /dev/null', '@@ -1,2 +0,0 @@', '-a', '-b', ''].join('\n') : SWAP_DELTA)
      fake.hooks.diff = DIFF.split(/(?=^diff --git )/m).filter(s => !s.includes('src/one.ts')).join('')
      await run()
      expect(rowOf('F1').status).toBe('removed')
      expect(widenOf()).toMatchObject({ window: 'delta', widen: { status: 'not_open' } })
      expect(fetches()).toBe(0)
    })

    it('reopened: a row a developer reopened is not widened', async () => {
      stub()
      swap()
      await firstReview()
      push(HEAD_B)
      found = []
      claims = [{ id: 'F1', status: 'fixed', evidence: FIX_LINE }]
      await run()
      mention(summary().id, 'F1 still applies.')
      replyWith('', [decide('F1', 'F1 still applies.', { action: 'reopen' })])
      await run()
      expect(rowOf('F1').status).toBe('reopened')
      push(HEAD_C)
      fake.hooks.commitDiff = () => OTHER_DELTA
      claims = [{ id: 'F1', status: 'fixed', evidence: SAVE }]
      await run()
      expect(widenOf()).toMatchObject({ reason: 'g2', window: 'delta', widen: { status: 'reopened' } })
      expect(ancestor()).not.toHaveBeenCalled()
      expect(fetches()).toBe(0)
    })

    it('bundled: a bundled run is never widened', async () => {
      cfg.review.bundledReview = true
      cfg.anthropic.maxInputTokens = 2600
      fake.hooks.diff = PATHS.map(p => bulk(p, 120)).join('')
      found = [POOL, NULLS, RACE]
      const original = completeStructured.getMockImplementation()!
      completeStructured.mockImplementation(async (system: string, user: unknown, schema: any, opts: unknown) => {
        if (schema?.properties?.summary && system.includes('## BUNDLED REVIEW')) {
          const files = (system.match(/the diff contains only: (.*?). Review only/)?.[1] ?? '').split(', ')
          return { object: { ...object(found.filter(f => files.includes(f.file!))), ...(schema.properties.prior_status ? { prior_status: claims } : {}) }, usage: plain }
        }
        return original(system, user, schema, opts)
      })
      stub()
      swap()
      await run()
      push(HEAD_B)
      fake.hooks.commitDiff = () => OTHER_DELTA
      found = []
      claims = []
      await run()
      push(HEAD_C)
      fake.hooks.commitDiff = base => (base === B12 ? OTHER_DELTA : SWAP_DELTA)
      claims = [{ id: 'F1', status: 'fixed', evidence: SAVE }]
      await run()
      expect(rowOf('F1').status).toBe('open')
      expect(widenOf()).toMatchObject({ window: 'delta', widen: { status: 'bundled' } })
      expect(ancestor()).not.toHaveBeenCalled()
      expect(fetches()).toBe(0)
    })
  })

  it('an identical re-report named with a diff prefix is still a re-report', async () => {
    await toThird()
    found = [{ ...POOL, file: 'b/src/one.ts', lines: '6' }]
    await run()
    expect(rowOf('F1').status).toBe('open')
    expect(widenOf()).toMatchObject({ window: 'delta', widen: { status: 'g4' } })
    expect(confirmOnlyCalls()).toHaveLength(0)
  })

  it('a re-report that names only the file basename is still a re-report', async () => {
    await toThird()
    found = [{ ...POOL, file: 'one.ts', lines: '6' }]
    await run()
    expect(rowOf('F1').status).toBe('open')
    expect(widenOf()).toMatchObject({ window: 'delta', widen: { status: 'g4' } })
  })

  it('base_unreachable: a rebase kept the found commit but dropped the delta base, so no content is read', async () => {
    await toThird()
    ancestor().mockImplementation(async (prefix: string) => (prefix === HEAD12 ? HEAD : null))
    await run()
    expect(rowOf('F1').status).toBe('open')
    expect(widenOf()).toMatchObject({ window: 'delta', widen: { status: 'base_unreachable', found: HEAD12 } })
    expect(ancestor()).toHaveBeenCalledTimes(2)
    expect(fetches()).toBe(0)
  })

  it('claims not started by the 60 s deadline are not fetched', async () => {
    stub()
    const three = Array.from({ length: 3 }, (_, i): F => ({ severity: 'HIGH', title: `Distinct late problem number ${i + 1} here`, file: 'src/one.ts', lines: String(5 + i * 4), body: `Late body ${i + 1}.` }))
    const fixedLine = (i: number): string => `const fixed_${i + 1} = guard(${i + 1})`
    contents[`src/one.ts@${HEAD}`] = lines({}, 60)
    contents[`src/one.ts@${HEAD_C}`] = lines(Object.fromEntries(three.map((_, i) => [5 + i * 4, fixedLine(i)])), 60)
    found = three
    await run()
    push(HEAD_B)
    fake.hooks.commitDiff = () => OTHER_DELTA
    found = []
    claims = []
    await run()
    push(HEAD_C)
    claims = three.map((_, i) => ({ id: `F${i + 1}`, status: 'fixed' as const, evidence: fixedLine(i) }))
    const realNow = Date.now()
    let skew = 0
    ancestor().mockImplementation(async () => { skew += 61_000; return HEAD })
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow + skew)
    try {
      await run()
    } finally { clock.mockRestore() }
    expect(record().inline.compact.fixed_widen).toMatchObject({ eligible: 3, tried: 1 })
    expect(widenOf('F2')).toMatchObject({ window: 'delta', widen: { status: 'deadline' } })
    expect(widenOf('F3')).toMatchObject({ window: 'delta', widen: { status: 'deadline' } })
    expect(logged('Since-found re-check passed its 60s deadline: F2, F3 not checked')).toBe(true)
    expect(fetches()).toBe(2)
  })

  it('seven eligible claims: five tried by rank, two capped, one cap line, one second call', async () => {
    stub()
    const seven = Array.from({ length: 7 }, (_, i): F => ({ severity: 'HIGH', title: `Distinct capped problem number ${i + 1} here`, file: 'src/one.ts', lines: String(5 + i * 4), body: `Capped body ${i + 1}.` }))
    const fixedLine = (i: number): string => `const fixed_${i + 1} = guard(${i + 1})`
    contents[`src/one.ts@${HEAD}`] = lines({}, 60)
    contents[`src/one.ts@${HEAD_C}`] = lines(Object.fromEntries(seven.map((_, i) => [5 + i * 4, fixedLine(i)])), 60)
    found = seven
    await run()
    push(HEAD_B)
    fake.hooks.commitDiff = () => OTHER_DELTA
    found = []
    claims = []
    await run()
    push(HEAD_C)
    claims = seven.map((_, i) => ({ id: `F${i + 1}`, status: 'fixed' as const, evidence: fixedLine(i) }))
    completeStructured.mockClear()
    await run()
    expect(record().inline.compact.fixed_widen).toEqual({ eligible: 7, tried: 5, gate_ok: 5, confirmed: 5, capped: 2 })
    expect(rows().filter(f => f.status === 'fixed').map(f => f.id)).toEqual(['F1', 'F2', 'F3', 'F4', 'F5'])
    expect(widenOf('F6')).toMatchObject({ window: 'delta', widen: { status: 'capped' } })
    expect(widenOf('F7')).toMatchObject({ window: 'delta', widen: { status: 'capped' } })
    expect(logged('Since-found re-check capped at 5: F6, F7 not checked')).toBe(true)
    expect(sinceFoundCalls()).toHaveLength(1)
    expect(ancestor()).toHaveBeenCalledTimes(2)
    expect(fetches()).toBe(2)
  })

  describe('the second judge call', () => {
    it('is not made when no claim is eligible or every eligible claim fails, and costs nothing then', async () => {
      await toThird()
      ancestor().mockResolvedValue(null)
      await run()
      expect(sinceFoundCalls()).toHaveLength(0)
      expect(record().inline.compact).not.toHaveProperty('fixed_confirm_since_found')
      const failed = { cost: record().cost_usd, tokens: record().tokens }
      resetWorld()
      await toThird()
      delete raw().ancestorCommit
      await run()
      expect({ cost: record().cost_usd, tokens: record().tokens }).toEqual(failed)
    })

    it('unsure and an omitted answer keep the row open and record the since-found window', async () => {
      for (const verdict of ['unsure', 'missing']) {
        resetWorld()
        await toThird()
        verdicts = { F1: verdict }
        await run()
        expect(rowOf('F1').status).toBe('open')
        expect(widenOf()).toEqual({ id: 'F1', accepted: false, reason: verdict === 'unsure' ? 'judge_unsure' : 'judge_missing', window: 'since_found', widen: { status: 'ok', found: HEAD12, delta_reason: 'g2' } })
        expect(record().inline.compact.fixed_widen).toEqual({ eligible: 1, tried: 1, gate_ok: 1, confirmed: 0, capped: 0 })
      }
    })

    it('not_fixed is a verdict like any other', async () => {
      await toThird()
      verdicts = { F1: 'not_fixed' }
      await run()
      expect(rowOf('F1').status).toBe('open')
      expect(widenOf()).toMatchObject({ accepted: false, reason: 'judge_not_fixed', window: 'since_found' })
    })

    it('a thrown call closes nothing and still counts the usage it spent', async () => {
      await toThird()
      confirmFail = Object.assign(new Error('boom'), { usage: { input_tokens: 5000, output_tokens: 7 } })
      await run()
      expect(rowOf('F1').status).toBe('open')
      expect(record().inline.compact.fixed_confirm_since_found).toEqual({ status: 'failed', model: 'claude-haiku-5-5', claims: 1, tokens: null, cost_usd: null })
      expect(record().tokens.input).toBeGreaterThanOrEqual(5000)
      expect(widenOf()).toMatchObject({ reason: 'judge_missing', window: 'since_found' })
    })

    it('a content-filter refusal is recorded under its own stage', async () => {
      await toThird()
      confirmFail = new ContentFilterError({ signal: 'native_refusal', nativeFinishReason: 'refusal', usage: { input_tokens: 100, output_tokens: 0, cost_usd: 0.001 } })
      await run()
      expect(rowOf('F1').status).toBe('open')
      expect(record().content_filter).toEqual([expect.objectContaining({ stage: 'fixed_confirm_since_found' })])
      expect(record().inline.compact.fixed_confirm_since_found.status).toBe('refused')
    })

    it('is priced at the judge model into the run', async () => {
      await toThird()
      confirmUsage = { input_tokens: 2_000_000, output_tokens: 0 }
      const before = remainderProbe.fallbacks
      await run()
      const sub = record().inline.compact.fixed_confirm_since_found
      expect(sub.cost_usd).toBeGreaterThan(0.5)
      expect(record().cost_usd).toBeGreaterThanOrEqual(sub.cost_usd)
      expect(record().cost_usd - sub.cost_usd).toBeLessThan(0.05)
      expect(remainderProbe.fallbacks).toBe(before)
    })

    it('leaves the first call exactly as it is without the widened claim', async () => {
      const F2_FIX = 'const fix_two = guard(two)'
      const twoClaims = (): void => { claims = [{ id: 'F1', status: 'fixed', evidence: SAVE }, { id: 'F2', status: 'fixed', evidence: F2_FIX }] }
      const third = async (): Promise<void> => {
        await toThird()
        fake.hooks.commitDiff = base => (base === B12 ? OTHER_DELTA + delta('src/two.ts', 10, F2_FIX) : SWAP_DELTA)
        twoClaims()
        await run()
      }
      await third()
      expect(confirmOnlyCalls()).toHaveLength(2)
      const ids = (c: any[]): string[] => c[2].properties.fixed_confirmations.items.properties.id.enum
      expect(ids(confirmOnlyCalls()[0])).toEqual(['F2'])
      expect(ids(confirmOnlyCalls()[1])).toEqual(['F1'])
      const withWiden = confirmOnlyCalls()[0]
      expect(rowOf('F1').status).toBe('fixed')
      expect(rowOf('F2').status).toBe('fixed')
      expect(record().inline.compact.fixed_confirm).toMatchObject({ status: 'succeeded' })
      resetWorld()
      await toThird()
      fake.hooks.commitDiff = base => (base === B12 ? OTHER_DELTA + delta('src/two.ts', 10, F2_FIX) : SWAP_DELTA)
      twoClaims()
      claims[0] = { id: 'F1', status: 'fixed', evidence: 'short' }
      await run()
      expect(widenOf('F1')).toMatchObject({ reason: 'g2' })
      expect(widenOf('F1')).not.toHaveProperty('window')
      expect(confirmOnlyCalls()).toHaveLength(1)
      expect(confirmOnlyCalls()[0]).toEqual(withWiden)
    })
  })

  describe('accounting', () => {
    const blockIds = (): string[] => (summary().body.match(/^#### (F\d+)/gm) ?? []).map(l => l.slice(5))
    const crowded = async (via: 'delta' | 'window'): Promise<{ body: string; cap: unknown; ids: string[] }> => {
      resetWorld()
      stub()
      const QUOTE = 'const patched_two = guard(two)'
      const twenty = Array.from({ length: 20 }, (_, i): F => ({ severity: 'MEDIUM', title: `Distinct crowded problem number ${i + 1} here`, file: 'src/one.ts', lines: String(5 + i * 2), body: `Crowded body ${i + 1}.` }))
      contents[`src/one.ts@${HEAD}`] = lines({}, 60)
      contents[`src/one.ts@${HEAD_C}`] = lines({ 7: QUOTE }, 60)
      found = twenty
      await run()
      push(HEAD_B)
      fake.hooks.commitDiff = () => OTHER_DELTA
      found = [RACE]
      claims = []
      await run()
      expect(record().inline.compact.cap).toMatchObject({ shown: 20, parked: ['F20'] })
      push(HEAD_C)
      fake.hooks.commitDiff = base => (via === 'delta' && base === B12 ? delta('src/one.ts', 7, QUOTE) : OTHER_DELTA)
      found = []
      claims = [{ id: 'F2', status: 'fixed', evidence: QUOTE }]
      await run()
      expect(rowOf('F2')).toMatchObject({ status: 'fixed', closed: 3 })
      return { body: summary().body, cap: record().inline.compact.cap, ids: blockIds() }
    }

    it('at the cap: a close through the found window promotes the parked row exactly as a delta close does', async () => {
      const viaDelta = await crowded('delta')
      const viaWindow = await crowded('window')
      expect(viaWindow.body).toBe(viaDelta.body)
      expect(viaWindow.cap).toEqual(viaDelta.cap)
      expect(viaWindow.cap).toMatchObject({ limit: 20, shown: 20, parked: [] })
      expect(viaWindow.ids).toContain('F20')
      expect(viaWindow.ids).not.toContain('F2')
    })

    it('a developer reopen in the same run lands after the close, as after a delta close', async () => {
      await toThird()
      mention(summary().id, 'F1 still applies.')
      replyWith('', [decide('F1', 'F1 still applies.', { action: 'reopen' })])
      await run()
      expect(rowOf('F1').status).toBe('reopened')
    })
  })
})
