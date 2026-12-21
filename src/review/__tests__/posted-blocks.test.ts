import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { VCSAdapter, PRInfo } from '../../vcs/adapter.js'

vi.mock('../../config.js', () => ({
  config: {
    llmApiKey: 'k',
    anthropic: { apiKey: 'k', model: 'claude-haiku-4-5-20251001', maxRetries: 1, maxInputTokens: 150000, maxTokens: 32000, modelContextTokens: 0 },
    judge: { model: '', maxRetries: 1, effort: '', policy: { keepMinor: false, keepUnverified: false }, fileContext: false, quality: false, shownAnchors: false, proposals: false, suggestedFixes: false },
    breadth: { enabled: false, model: '', effort: '', minFiles: 2, minUntouched: 1, benchmarkDeadlineSeconds: 840, priorityTargets: false },
    lenses: { enabled: false, list: '', model: '', recommend: false },
    agentIdentity: 'test-bot',
    reply: { maxComments: 3, model: '', skipDirectedElsewhere: false },
    review: { maxFindings: 0, splitCheck: false, todoScan: false, effort: '', enableNitpicks: false, secondLook: false, secondLookBreadthTargets: false, bundledReview: false, maxBundles: 8, lineNumbers: false },
    context: { maxFiles: 20, maxFileLines: 500 },
    skipSourceBranches: [],
    skipTargetBranches: [],
    onlyTargetBranches: [],
    trigger: { event: '', commentAuthor: '', ignoreCommentAuthors: [] },
    diffExcludePatterns: [],
    thresholds: { minChangedFiles: 0, maxChangedFiles: 200, minChangedLines: 0, maxChangedLines: 3000 },
    vcsProvider: 'bitbucket',
    bitbucket: { workspace: 'test', baseUrl: '', username: 'bot', token: 'x' },
  },
  modelContextWindow: () => 200_000,
}))

vi.mock('../client.js', () => ({ runReview: vi.fn(), runCommentResponse: vi.fn(), runJudge: vi.fn(), runBreadth: vi.fn(), runLens: vi.fn() }))
vi.mock('../../prompt/loader.js', () => ({ loadPrompt: vi.fn() }))
vi.mock('../../context/fetcher.js', () => ({ fetchContext: vi.fn() }))
vi.mock('../usage.js', async (importOriginal) => ({ ...(await importOriginal() as object), getBuildCommit: () => 'testbuild', logUsageRecord: vi.fn() }))
vi.mock('../../llm/provider.js', () => ({ createProvider: vi.fn() }))

import { review } from '../index.js'
import { config } from '../../config.js'
import { runReview, runJudge } from '../client.js'
import { loadPrompt } from '../../prompt/loader.js'
import { fetchContext } from '../../context/fetcher.js'
import { createProvider } from '../../llm/provider.js'
import { renderReview, renderFinding, buildReviewFooter, type ReviewObject, type ReviewFinding } from '../formatter.js'
import { ContentFilterError } from '../../llm/shared.js'
import { PARTIAL_FILTER_LINE } from '../content-filter.js'
import { AZURE_MARKUP, MARKDOWN } from '../../render/markup.js'
import { postFindings } from '../posted-findings.js'
import { hadFindings } from '../../render/finding-format.js'
import { COMMENT_BUDGET, renderFixBlock, stripSuggestedFixes } from '../suggested-fix.js'

const cfg = config as any
const COMMIT = 'aaa111222333'
const DIFF = [
  'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -10,3 +10,6 @@\n+import { foo } from \'./foo\'\n+foo()\n+bar()\n',
  'diff --git a/src/b.ts b/src/b.ts\n--- a/src/b.ts\n+++ b/src/b.ts\n@@ -1,1 +1,3 @@\n+export const b = 1\n+export const b2 = 2\n',
].join('')
const pr: PRInfo = { id: '100', title: 'Test PR', description: 'A test PR', author: 'dev', sourceBranch: 'feature/test', targetBranch: 'develop', sourceCommit: COMMIT.padEnd(40, 'f') }

const at = (severity: ReviewFinding['severity'], title: string, lines: string, body = `${title} body.`, file = 'src/a.ts'): ReviewFinding => ({ severity, title, file, lines, body })
const LOW = at('LOW', 'Unused import', '10', 'Remove it.\nIt is never read.')
const MED = at('MEDIUM', 'Missing await', '11', 'Await foo().\n```ts\nawait foo()\n```\nOtherwise the rejection is lost.')
const HIGH = at('HIGH', 'Crash on null', '12')
const reviewWith = (findings: ReviewFinding[]): ReviewObject =>
  ({ summary: 'ok', findings, behavioral_diff: ['b'], production_risk: [], unresolved_questions: ['q?'] })

const completeStructured = vi.fn()
const isJudge = (schema: unknown) => !!(schema as { properties: Record<string, unknown> }).properties.decisions
type Decide = (i: number) => Record<string, unknown>

async function clients(reviewObj: ReviewObject, decide: Decide = () => ({})) {
  const actual = await vi.importActual<typeof import('../client.js')>('../client.js')
  vi.mocked(createProvider).mockReturnValue({ complete: vi.fn(), completeStructured } as never)
  vi.mocked(runReview).mockImplementation(actual.runReview)
  vi.mocked(runJudge).mockImplementation(actual.runJudge)
  completeStructured.mockReset()
  completeStructured.mockImplementation(async (_system: string, user: string, schema: unknown) => {
    if (!isJudge(schema)) return { object: structuredClone(reviewObj), usage: { input_tokens: 1000, output_tokens: 200 } }
    const ids = [...user.matchAll(/^- \[c(\d+)\]/gm)].map(m => Number(m[1]))
    return {
      object: {
        decisions: ids.map(i => ({ candidate_id: `c${i}`, reason_category: 'validated', evidence: 'src/a.ts:10', note: 'n', score: 8, ...decide(i) })),
        summary: 'Judged.', behavioral_diff: ['b'], production_risk: [], unresolved_questions: [], merge_confidence: 70,
      },
      usage: { input_tokens: 800, output_tokens: 300 },
    }
  })
}

const FOOTER = buildReviewFooter('test-bot', 'claude-haiku-4-5-20251001', 'repo', 1, COMMIT, 'testbuild')
const stampedFooter = `\n\n---\n*Reviewed by test-bot (claude-haiku-4-5-20251001) | Prompt: repo | Review #1 | Commit: ${COMMIT} | Build: testbuild*`

function makeAdapter(opts: { diff?: string; files?: string[]; markup?: unknown; previous?: Array<() => unknown>; commit?: string } = {}): VCSAdapter {
  const previous = opts.previous ?? []
  let calls = 0
  return {
    getPullRequestInfo: vi.fn().mockResolvedValue(opts.commit ? { ...pr, sourceCommit: opts.commit.padEnd(40, 'f') } : pr),
    getDiff: vi.fn().mockResolvedValue(opts.diff ?? DIFF),
    getChangedFiles: vi.fn().mockResolvedValue((opts.files ?? ['src/a.ts', 'src/b.ts']).map(path => ({ path, status: 'modified' }))),
    getFileContent: vi.fn().mockResolvedValue(''),
    getRepoFileContent: vi.fn().mockResolvedValue(null),
    postComment: vi.fn().mockResolvedValue(undefined),
    getPreviousReviewComments: vi.fn(async () => (previous[Math.min(calls++, previous.length - 1)]?.() ?? [])),
    getRepliesToReviewComments: vi.fn().mockResolvedValue({ replies: [], agentReplyCount: 0 }),
    postReply: vi.fn().mockResolvedValue(undefined),
    getCommitDiff: vi.fn().mockResolvedValue(opts.commit ? DIFF : ''),
    ...(opts.markup ? { markup: opts.markup } : {}),
  } as unknown as VCSAdapter
}

async function run(opts: { dryRun?: boolean; adapter?: () => VCSAdapter } = {}) {
  const adapter = (opts.adapter ?? makeAdapter)()
  const lines: string[] = []
  const spies = (['log', 'warn', 'error'] as const).map(level => vi.spyOn(console, level).mockImplementation((...a: unknown[]) => {
    const text = a.map(String).join(' ')
    if (!text.startsWith('\n=== Usage ===')) lines.push(`${level}: ${text}`)
  }))
  let record
  try {
    record = await review(adapter, '100', opts.dryRun ?? false, undefined, 'off', false, 'repo')
  } finally {
    for (const s of spies) s.mockRestore()
  }
  const posted = vi.mocked(adapter.postComment).mock.calls[0]?.[1] as string | undefined
  return { record: { ...record!, timestamp: '', duration_ms: 0 }, posted, lines }
}

const azure = () => makeAdapter({ markup: AZURE_MARKUP })
const ids = (text: string) => [...text.matchAll(/^#### (F\d+) · (HIGH|MEDIUM|LOW) – (.+)$/gm)].map(m => `${m[1]} ${m[2]} ${m[3]}`)
const section = (path: string) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,1 +1,120 @@\n${Array.from({ length: 120 }, (_, i) => `+const line${i} = ${i}`).join('\n')}\n`
const BUNDLE_FILES = ['a/one.ts', 'a/two.ts', 'b/one.ts', 'b/two.ts']
const bigAdapter = () => makeAdapter({ diff: BUNDLE_FILES.map(section).join(''), files: BUNDLE_FILES })

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('JOB_NAME', '')
  vi.stubEnv('BUILD_NUMBER', '')
  vi.stubEnv('BUILD_URL', '')
  cfg.judge.model = ''
  cfg.judge.suggestedFixes = false
  cfg.breadth.enabled = false
  cfg.review.bundledReview = false
  cfg.anthropic.maxInputTokens = 150000
  vi.mocked(loadPrompt).mockResolvedValue({ content: 'System prompt here', source: 'repo' })
  vi.mocked(fetchContext).mockResolvedValue([])
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.mocked(runReview).mockReset()
  vi.mocked(runJudge).mockReset()
})

describe('classic blocks through review()', () => {
  it('reviewer-only: blocks carry ids in posted order, with the footer and the next run reading them', async () => {
    const obj = reviewWith([LOW, MED, HIGH])
    await clients(obj)
    const { posted, record, lines } = await run()
    expect(ids(posted!)).toEqual(['F1 HIGH Crash on null', 'F2 MEDIUM Missing await', 'F3 LOW Unused import'])
    const ordered = { ...obj, findings: [HIGH, MED, LOW] }
    expect(posted).toBe(renderReview(ordered, { posted: { ids: ['F1', 'F2', 'F3'], markup: MARKDOWN } }) + stampedFooter)
    expect(posted).toContain('#### F2 · MEDIUM – Missing await\n`src/a.ts:11`\n\n  Await foo(). `ts await foo() ` Otherwise the rejection is lost.')
    expect(lines).toContain('log:   Finding ids: F1-F3')
    expect('finding_format_fallback' in record).toBe(false)
    expect(hadFindings(posted!)).toBe(true)
  })

  it('judged: a downgraded HIGH takes its place and the ids follow the posted order', async () => {
    await clients(reviewWith([at('HIGH', 'Race', '10'), LOW, HIGH, MED]), i => (i === 0 ? { reason_category: 'unconfirmed_high' } : {}))
    cfg.judge.model = 'judge-model'
    const { posted } = await run()
    expect(ids(posted!)).toEqual(['F1 HIGH Crash on null', 'F2 MEDIUM Race', 'F3 MEDIUM Missing await', 'F4 LOW Unused import'])
  })

  it('a second review keeps the id of a finding it lists again and numbers a new one after the highest', async () => {
    await clients(reviewWith([HIGH]))
    const first = (await run()).posted!
    await clients(reviewWith([at('LOW', 'Another', '11'), HIGH]))
    const adapter = () => makeAdapter({ commit: 'bbb111222333', previous: [() => [{ id: '1', body: first, createdOn: '2026-03-10T10:00:00Z' }]] })
    const second = await run({ adapter })
    expect(ids(second.posted!)).toEqual(['F1 HIGH Crash on null', 'F2 LOW Another'])
    expect(second.lines).toContain('log:   Finding ids: F2 (1 reused: F1)')
  })

  it('survives a provider that skips the schema: numeric lines, an array of lines, a null body and a numeric title', async () => {
    const odd = { severity: 'HIGH', title: 123, file: 'src/a.ts', lines: 42, body: null } as unknown as ReviewFinding
    const arr = { severity: 'MEDIUM', title: 'Array lines', file: 'src/a.ts', lines: [10, 12], body: 'b' } as unknown as ReviewFinding
    await clients(reviewWith([odd, arr]))
    const { posted, record } = await run()
    expect(ids(posted!)).toEqual(['F1 HIGH 123', 'F2 MEDIUM Array lines'])
    expect(posted).toContain('#### F1 · HIGH – 123\n`src/a.ts:42`\n\n#### F2')
    expect(posted).toContain('#### F2 · MEDIUM – Array lines\n`src/a.ts:10-12`\n\n  b')
    expect('finding_format_fallback' in record).toBe(false)
  })

  it('bundled: the merge order is kept and the partial-review line stays after the last block', async () => {
    cfg.review.bundledReview = true
    cfg.anthropic.maxInputTokens = 2000
    vi.mocked(runReview).mockImplementation(async (...args: unknown[]) => {
      const diff = args[6] as string
      if (diff.includes('b/one.ts')) throw new ContentFilterError({ signal: 'native_refusal', nativeFinishReason: 'refusal', usage: { input_tokens: 400, output_tokens: 0 } })
      const o = reviewWith([at('MEDIUM', 'Problem in a/one.ts', '5', 'bad', 'a/one.ts')])
      return { text: renderReview(o), usage: { input_tokens: 100, output_tokens: 10 }, review: o }
    })
    const { posted } = await run({ adapter: bigAdapter })
    expect(posted).toContain('#### F1 · MEDIUM – Problem in a/one.ts\n`a/one.ts:5`\n\n  bad\n\n' + PARTIAL_FILTER_LINE + '\n\n### Behavioral Diff')
  })

  it('bundled and judged: severity-sorted blocks', async () => {
    cfg.review.bundledReview = true
    cfg.anthropic.maxInputTokens = 2000
    vi.mocked(runReview).mockImplementation(async (...args: unknown[]) => {
      const inA = (args[6] as string).includes('a/one.ts')
      const o = reviewWith(inA ? [at('LOW', 'Alpha nit', '5', 'nit', 'a/one.ts')] : [at('HIGH', 'Beta crash', '5', 'crash', 'b/one.ts')])
      return { text: renderReview(o), usage: { input_tokens: 100, output_tokens: 10 }, review: o }
    })
    const actual = await vi.importActual<typeof import('../client.js')>('../client.js')
    vi.mocked(createProvider).mockReturnValue({ complete: vi.fn(), completeStructured } as never)
    vi.mocked(runJudge).mockImplementation(actual.runJudge)
    completeStructured.mockReset()
    completeStructured.mockImplementation(async () => ({
      object: { decisions: [{ candidate_id: 'c0', reason_category: 'validated', evidence: 'e', note: 'n', score: 8 }], summary: 'J.', behavioral_diff: [], production_risk: [], unresolved_questions: [], merge_confidence: 70 },
      usage: { input_tokens: 100, output_tokens: 10 },
    }))
    cfg.judge.model = 'judge-model'
    const { posted } = await run({ adapter: bigAdapter })
    expect(ids(posted!)).toEqual(['F1 HIGH Beta crash', 'F2 LOW Alpha nit'])
  })

  it('dry-run prints exactly the comment the same run would post', async () => {
    await clients(reviewWith([LOW, HIGH]))
    const posted = (await run()).posted!
    const dry = await run({ dryRun: true })
    expect(dry.lines).toContain(`log: ${posted}`)
  })
})

describe('fallbacks on Azure DevOps', () => {
  const INPUT = at('HIGH', '<input> lacks a label', '12', 'The <div> never closes.')

  it('a normal Azure post defangs titles and bodies, never the location, and writes no field', async () => {
    await clients(reviewWith([{ ...INPUT, file: 'src/<x>.ts' }]))
    const { posted, record } = await run({ adapter: azure })
    expect(posted).toContain('#### F1 · HIGH – <\u200binput> lacks a label\n`src/<x>.ts:12`\n\n  The <\u200bdiv> never closes.')
    expect('finding_format_fallback' in record).toBe(false)
  })

  it('an off-enum severity posts the list with the defang, logs it and records the reason', async () => {
    await clients(reviewWith([{ ...INPUT, severity: 'URGENT' as never }]))
    const { posted, record, lines } = await run({ adapter: azure })
    expect(posted).toContain('- **URGENT – <\u200binput> lacks a label** (`src/a.ts:12`)\n  The <\u200bdiv> never closes.')
    expect(lines).toContain('log:   Posted format: legacy (off_enum)')
    expect(record.finding_format_fallback).toBe('off_enum')
  })

  it('on Bitbucket an off-enum post is today\'s bytes with the same log and field', async () => {
    await clients(reviewWith([{ ...INPUT, severity: 'URGENT' as never }]))
    const { posted, record, lines } = await run()
    expect(posted).toBe(renderReview(reviewWith([{ ...INPUT, severity: 'URGENT' as never }])) + stampedFooter)
    expect(lines).toContain('log:   Posted format: legacy (off_enum)')
    expect(record.finding_format_fallback).toBe('off_enum')
  })

  it('a dry run records the fallback it computed', async () => {
    await clients(reviewWith([{ ...INPUT, severity: 'URGENT' as never }]))
    expect((await run({ adapter: azure, dryRun: true })).record.finding_format_fallback).toBe('off_enum')
  })

  it('DEDUP_SKIP drops the field, since nothing was posted', async () => {
    await clients(reviewWith([{ ...INPUT, severity: 'URGENT' as never }]))
    const raced = () => [{ id: '9', body: `### Summary\nx${FOOTER}`, createdOn: '2026-03-10T10:00:00Z' }]
    const adapter = () => makeAdapter({ markup: AZURE_MARKUP, previous: [() => [], raced] })
    const { record } = await run({ adapter })
    expect(record.action).toBe('DEDUP_SKIP')
    expect('finding_format_fallback' in record).toBe(false)
  })
})

describe('each fallback reason through review() on Azure', () => {
  const INPUT = at('HIGH', '<input> lacks a label', '12', 'The <div> never closes.')
  const NOTE = '<!-- JUDGE_NOTES: dropped -->'
  const check = async (findings: ReviewFinding[], summary: string | undefined, reason: string, previous?: string) => {
    await clients({ ...reviewWith(findings), ...(summary ? { summary } : {}) })
    const adapter = previous
      ? () => makeAdapter({ markup: AZURE_MARKUP, commit: 'bbb111222333', previous: [() => [{ id: '1', body: previous, createdOn: '2026-03-10T10:00:00Z' }]] })
      : azure
    const out = await run({ adapter })
    expect(out.lines).toContain(`log:   Posted format: legacy (${reason})`)
    expect(out.record.finding_format_fallback).toBe(reason)
    return out.posted!
  }

  it('off_enum', async () => {
    expect(await check([{ ...INPUT, severity: 'URGENT' as never }], undefined, 'off_enum')).toContain('- **URGENT – <\u200binput> lacks a label**')
  })
  it('changed: cleanup edited the narrative, so Azure keeps today raw bytes', async () => {
    expect(await check([INPUT], `ok ${NOTE}`, 'changed')).toContain('- **HIGH – <input> lacks a label**')
  })
  it('changed, not off_enum, when both hold', async () => {
    expect(await check([{ ...INPUT, severity: 'URGENT' as never }], `ok ${NOTE}`, 'changed')).toContain('- **URGENT – <input> lacks a label**')
  })
  it('not_found: cleanup edited the list itself', async () => {
    expect(await check([{ ...INPUT, body: `The <div> never closes.${NOTE}` }], undefined, 'not_found')).toContain('- **HIGH – <input> lacks a label**')
  })
  it('head_fence: the list is kept and escaped', async () => {
    expect(await check([INPUT], '```ts\nopen', 'head_fence')).toContain('- **HIGH – <\u200binput> lacks a label**')
  })
  it('id_overflow: a prior review at F999999', async () => {
    const prior = renderReview(reviewWith([HIGH]), { posted: { ids: ['F999999'], markup: MARKDOWN } }) + buildReviewFooter('test-bot', 'claude-haiku-4-5-20251001', 'repo', 1, 'ccc111222333', 'testbuild')
    expect(await check([INPUT], undefined, 'id_overflow', prior)).toContain('- **HIGH – <\u200binput> lacks a label**')
  })
})

describe('postFindings fallbacks', () => {
  const F = (title: string, severity = 'HIGH', body = 'b'): ReviewFinding => ({ severity: severity as ReviewFinding['severity'], title, file: 'a.ts', lines: '1', body })
  const obj = (findings: ReviewFinding[]) => reviewWith(findings)
  const make = (findings: ReviewFinding[], over: { text?: string; markup?: typeof MARKDOWN; previous?: string[]; render?: (p?: unknown) => string } = {}) => {
    const plain = renderReview(obj(findings))
    return postFindings({
      base: { text: over.text ?? plain }, findings,
      render: (_o, p) => over.render?.(p) ?? renderReview(obj(findings), { posted: p }),
      markup: over.markup ?? AZURE_MARKUP, previous: (over.previous ?? []).map(body => ({ body })),
    })
  }
  let logged: string[]
  beforeEach(() => { logged = []; vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logged.push(a.map(String).join(' ')) }) })
  afterEach(() => { vi.restoreAllMocks() })

  it('writes blocks when the render proves the text', () => {
    const r = make([F('<input> x')])
    expect(r.fallback).toBeUndefined()
    expect(r.text).toContain('#### F1 · HIGH – <\u200binput> x\n`a.ts:1`\n\n  b')
    expect(logged).toEqual(['  Finding ids: F1'])
  })
  it('not_found: raw text, the list is not in the text', () => {
    const r = make([F('<input> x')], { text: '### Findings\nNo findings.' })
    expect(r).toEqual({ text: '### Findings\nNo findings.', fallback: 'not_found' })
    expect(logged).toEqual(['  Posted format: legacy (not_found)'])
  })
  it('changed: cleanup altered the text, so Azure gets today\'s raw bytes', () => {
    const plain = renderReview(obj([F('<input> x')]))
    const r = make([F('<input> x')], { text: plain.replace('### Summary\nok', '### Summary\nedited') })
    expect(r.fallback).toBe('changed')
    expect(r.text).toContain('- **HIGH – <input> x**')
    expect(r.posted).toBeUndefined()
  })
  it('head_fence: an open fence before the list keeps the list, escaped on Azure', () => {
    const o = { ...obj([F('<input> x')]), summary: '```ts\nopen' }
    const r = postFindings({ base: { text: renderReview(o) }, findings: o.findings, render: (_x, p) => renderReview(o, { posted: p }), markup: AZURE_MARKUP, previous: [] })
    expect(r.fallback).toBe('head_fence')
    expect(r.text).toContain('- **HIGH – <\u200binput> x**')
    expect(r.posted?.ids).toBeUndefined()
  })
  it('off_enum: the list is escaped on Azure and untouched on Markdown', () => {
    const f = [F('<input> x', 'URGENT')]
    expect(make(f).text).toContain('- **URGENT – <\u200binput> x**')
    const md = make(f, { markup: MARKDOWN })
    expect(md.fallback).toBe('off_enum')
    expect(md.text).toBe(renderReview(obj(f)))
  })
  it('id_overflow: ids past 999999 fall back', () => {
    const prior = renderReview(obj([F('old')]), { posted: { ids: ['F999999'], markup: MARKDOWN } })
    const r = make([F('<input> new')], { previous: [prior] })
    expect(r.fallback).toBe('id_overflow')
    expect(r.text).toContain('- **HIGH – <\u200binput> new**')
  })
  it('no findings leaves the text alone, logs nothing and sets nothing', () => {
    const r = make([], { text: renderReview(obj([])) })
    expect(r).toEqual({ text: renderReview(obj([])) })
    expect(logged).toEqual([])
  })
  it('a Summary holding a column-0 Findings heading still counts for the quiet-post gate', () => {
    const text = `### Summary\n### Findings\nsee below\n\n### Findings\n#### F1 · HIGH – t\n\n### Behavioral Diff\nNone.`
    expect(hadFindings(text)).toBe(true)
  })
})

describe('suggested fixes over blocks', () => {
  const decide: Decide = i => (i === 0 ? { proposal: 'void 0' } : i === 2 ? { proposal: 'if (!x) return' } : {})
  const flagOn = async (d: Decide, objFindings = [LOW, MED, HIGH], opts: Parameters<typeof run>[0] = {}) => {
    await clients(reviewWith(objFindings), d)
    cfg.judge.model = 'judge-model'
    cfg.judge.suggestedFixes = true
    try { return await run(opts) } finally { cfg.judge.suggestedFixes = false }
  }

  it('a fence-bearing sibling body no longer widens the fence, so blocks use three backticks', async () => {
    const { posted, record } = await flagOn(decide)
    expect(posted).toContain(`  Crash on null body.${renderFixBlock('if (!x) return', '```')}\n\n#### F2 · MEDIUM – Missing await`)
    expect(posted).toContain(`  Remove it. It is never read.${renderFixBlock('void 0', '```')}\n\n### Behavioral Diff`)
    expect(record.suggested_fixes).toEqual({ rendered: 2, rejected: 0 })
    cfg.judge.suggestedFixes = false
    const off = await run()
    expect(stripSuggestedFixes(posted!)).toBe(off.posted)
  })

  it('a fix-free text sits above its block', async () => {
    const free = 'The import is never read.'
    const { posted, record } = await flagOn(i => (i === 0 ? { proposal: 'void 0', body_without_fix: free } : {}))
    expect(posted).toContain(`  ${free}${renderFixBlock('void 0', '```')}\n\n### Behavioral Diff`)
    expect(record.suggested_fixes).toEqual({ rendered: 1, rejected: 0, fix_free: 1 })
  })

  // The comment is body + footer, so a finding padded to 32000 characters in all sits exactly on the budget.
  const padded = async (extra: number, d: Decide) => {
    const base = await flagOn(d, [{ ...HIGH, body: 'x' }], {})
    const room = COMMENT_BUDGET - base.posted!.length
    return flagOn(d, [{ ...HIGH, body: 'x'.repeat(1 + room + extra) }])
  }
  it('renders at exactly COMMENT_BUDGET and skips one character over', async () => {
    const d: Decide = () => ({ proposal: 'void 0' })
    const exact = await padded(0, d)
    expect(exact.posted!.length).toBe(COMMENT_BUDGET)
    expect(exact.record.suggested_fixes).toEqual({ rendered: 1, rejected: 0 })
    const over = await padded(1, d)
    expect(over.record.suggested_fixes).toEqual({ rendered: 0, rejected: 0, skipped: 'size' })
    expect(over.posted).not.toContain('suggested-fix-v1')
  })

  it('fix_free drops while the fix still renders, when only the fix-free text is over budget', async () => {
    const only: Decide = i => (i === 0 ? { proposal: 'void 0' } : {})
    const withFree: Decide = i => (i === 0 ? { proposal: 'void 0', body_without_fix: 'y'.repeat(300) } : {})
    const findings = (pad: number): ReviewFinding[] => [{ ...HIGH, body: 'x'.repeat(250) }, { ...LOW, body: 'z'.repeat(pad) }]
    const probe = await flagOn(only, findings(1))
    const pad = 1 + COMMENT_BUDGET - probe.posted!.length
    const normal = await flagOn(only, findings(pad))
    expect(normal.posted!.length).toBe(COMMENT_BUDGET)
    expect(normal.record.suggested_fixes).toEqual({ rendered: 1, rejected: 0 })
    const free = await flagOn(withFree, findings(pad))
    expect(free.record.suggested_fixes).toEqual({ rendered: 1, rejected: 0 })
    expect(free.posted).toBe(normal.posted)
    const roomy = await flagOn(withFree, findings(pad - 100))
    expect(roomy.record.suggested_fixes).toEqual({ rendered: 1, rejected: 0, fix_free: 1 })
  })
})
