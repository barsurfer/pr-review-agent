import { describe, it, expect, vi, beforeEach } from 'vitest'

const cfg = vi.hoisted(() => ({
  llmProvider: 'anthropic',
  vcsProvider: 'bitbucket',
  llmApiKey: 'k',
  agentIdentity: 'review-bot',
  anthropic: { model: 'claude-sonnet-5-5', maxRetries: 1, maxInputTokens: 250000, maxTokens: 64000, extraPassMaxTokens: 0 },
  judge: { model: '', maxRetries: 1, effort: '', policy: { keepMinor: true, keepUnverified: true }, fileContext: false },
  breadth: { enabled: false, model: '', effort: '', minFiles: 1, minUntouched: 0, benchmarkDeadlineSeconds: 840, judgeReserveSeconds: 270, passDeadline: false },
  lenses: { enabled: false, list: 'rel', model: '', recommend: false },
  reply: { maxComments: 5, maxFindingReplies: 5, model: 'claude-haiku-5-5', skipDirectedElsewhere: false },
  review: {
    inlineReviews: true, inlineLowThreads: false, inlineAgentAccountId: '', inlineHide: [] as string[],
    maxFindings: 0, splitCheck: false, todoScan: false, effort: '', enableNitpicks: false, secondLook: false, lineNumbers: false, promptCache: false,
    targetMergeCheck: false, bundledReview: false, maxBundles: 8, cachedPassEffort: '',
  },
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
vi.mock('../../review/client.js', async importOriginal => ({ ...(await importOriginal() as object), runReview: vi.fn(), runJudge: vi.fn(), runCommentResponse: vi.fn() }))
vi.mock('../../prompt/loader.js', () => ({ loadPrompt: vi.fn() }))
vi.mock('../../context/fetcher.js', () => ({ fetchContext: vi.fn() }))
vi.mock('../../review/usage.js', async importOriginal => ({ ...(await importOriginal() as object), logUsageRecord: vi.fn() }))
const completeStructured = vi.fn()
vi.mock('../../llm/provider.js', () => ({ createProvider: vi.fn(() => ({ complete: vi.fn(), completeStructured })) }))

import { review } from '../../review/index.js'
import { runReview, runJudge } from '../../review/client.js'
import { loadPrompt } from '../../prompt/loader.js'
import { fetchContext } from '../../context/fetcher.js'
import { renderReview, hasReviewFooter, type ReviewObject } from '../../review/formatter.js'
import { buildAnswerMarker, parseAnswerMarker, parseRootMarker, SUMMARY_HEADER } from '../markers.js'
import { verify, withState } from '../state.js'
import { rootBody } from '../compose.js'
import { buildRootMarker } from '../markers.js'
import { BlockFormat } from '../../render/finding-parser.js'
import { renderFixBlock } from '../../render/finding-renderer.js'
import { AZURE_MARKUP } from '../../render/markup.js'
import { makeFake, httpErr, ME, HEAD, HEAD12, type Fake } from './fake-bitbucket.js'

const HEAD_B = 'b'.repeat(12) + '0'.repeat(28)
const B12 = HEAD_B.slice(0, 12)
const HEAD_C = 'c'.repeat(12) + '0'.repeat(28)
const C12 = HEAD_C.slice(0, 12)
const mockRunReview = vi.mocked(runReview)

const bulk = (path: string, n: number): string => [
  `diff --git a/${path} b/${path}`, 'new file mode 100644', 'index 0000000..1111111', '--- /dev/null', `+++ b/${path}`, `@@ -0,0 +1,${n} @@`,
  ...Array.from({ length: n }, (_, i) => `+export const ${path.replace(/\W/g, '_')}_${i} = ${i}`), '',
].join('\n')
const PATHS = ['src/one.ts', 'src/two.ts', 'src/three.ts']
const DIFF = PATHS.map(p => bulk(p, 40)).join('')
const DELTA = ['diff --git a/src/one.ts b/src/one.ts', 'index 1111111..2222222 100644', '--- a/src/one.ts', '+++ b/src/one.ts', '@@ -30,1 +30,1 @@', '-x', '+y', ''].join('\n')
const FILES = PATHS.map(path => ({ path, status: 'added' }))

type F = ReviewObject['findings'][number]
const POOL: F = { severity: 'HIGH', title: 'Pool leaks connections', file: 'src/one.ts', lines: '5', body: 'Connections are never released.' }
const NULLS: F = { severity: 'MEDIUM', title: 'Missing null check on user', file: 'src/two.ts', lines: '10', body: 'The user can be null here.' }
const RACE: F = { severity: 'HIGH', title: 'Race in token refresh', file: 'src/three.ts', lines: '15', body: 'Two refreshes can interleave.' }
const RETRY: F = { severity: 'MEDIUM', title: 'Unbounded retry loop', file: 'src/three.ts', lines: '30', body: 'The loop never stops.' }
const STYLE: F = { severity: 'LOW', title: 'Inconsistent naming', file: 'src/two.ts', lines: '20', body: 'Mixed naming styles.' }

const usage = { input_tokens: 1000, output_tokens: 500 }
const object = (findings: F[]): ReviewObject => ({
  summary: 'A change.', findings, behavioral_diff: [], production_risk: [], unresolved_questions: [],
  delta_stats: { resolved: 0, still_open: 0, new_findings: findings.length },
})
const answerWith = (findings: F[]) => { const o = object(findings); return { text: renderReview(o), usage, review: o } }
const reviewerFinds = (findings: F[]): void => { mockRunReview.mockImplementation(async () => answerWith(findings)) }

let fake: Fake

const run = (force: 'off' | 'clean' | 're-review' = 'off') => review(fake.adapter, '7', false, undefined, force)
const push = (head: string): void => { fake.hooks.head = head }
const summaries = () => fake.comments.filter(c => !c.parentId && !c.inline && c.body.startsWith(SUMMARY_HEADER))
const roots = () => fake.comments.filter(c => c.inline && !c.parentId)
const idsOf = () => roots().map(r => parseRootMarker(r.body)?.id).sort()
const rootOf = (title: string) => roots().filter(r => r.body.includes(title))
const writes = (): number => fake.calls.filter(c => ['root', 'summary', 'reply', 'edit'].includes(c)).length
const agentReplies = (rootId: number) => fake.comments.filter(c => c.parentId === rootId && c.authorIds[0] === ME)
const ask = (rootId: number, body = 'Why is this a problem?'): number => fake.add({ parentId: rootId, body, authorIds: ['dev'] })
const answerTo = (target: string, q: number): void => {
  completeStructured.mockResolvedValueOnce({ object: { answers: [{ id: target, through: String(q), text: 'Because it leaks.' }] }, usage: { input_tokens: 100, output_tokens: 50 } })
}
const neverClosed = (): void => {
  expect(fake.raw.resolveThread).not.toHaveBeenCalled()
  expect(fake.raw.reopenThread).not.toHaveBeenCalled()
  expect(fake.raw.postComment).not.toHaveBeenCalled()
}

beforeEach(() => {
  vi.clearAllMocks()
  completeStructured.mockReset()
  fake = makeFake()
  fake.hooks.diff = DIFF
  fake.hooks.files = FILES
  fake.hooks.commitDiff = () => DELTA
  Object.assign(cfg.review, { inlineReviews: true, inlineLowThreads: false, inlineAgentAccountId: '', inlineHide: [], promptCache: false, secondLook: false, bundledReview: false, effort: '', todoScan: false })
  Object.assign(cfg.reply, { maxComments: 5, maxFindingReplies: 5 })
  cfg.judge.model = ''
  Object.assign(cfg.lenses, { enabled: false, list: 'rel', sections: '', everyReview: true })
  vi.mocked(loadPrompt).mockResolvedValue({ content: 'System prompt here', source: 'repo' } as never)
  vi.mocked(fetchContext).mockResolvedValue([])
  reviewerFinds([])
})

const LONG: F = { severity: 'HIGH', title: 'Buffer · · ' + 'a'.repeat(120), file: 'src/one.ts', lines: '5', body: 'Never freed.' }

describe('rootBody', () => {
  const marker = buildRootMarker('F3', 'a'.repeat(12), {})
  it('writes the block with location, body and marker', () => {
    expect(rootBody({ severity: 'HIGH', title: 'Pool leaks', body: 'Never released.', id: 'F3', c12: 'a'.repeat(12), file: 'src/one.ts', lines: '5' }))
      .toBe(`#### F3 · HIGH – Pool leaks\n\`src/one.ts:5\`\n\n  Never released.\n\n${marker}`)
  })
  it('moves the dismissed predecessor to the meta line', () => {
    expect(rootBody({ severity: 'HIGH', title: 'T', body: 'b', id: 'F3', c12: 'a'.repeat(12), file: 'a.ts', was: 'F2' }))
      .toBe(`#### F3 · HIGH – T\n\`a.ts\` · was F2 (dismissed)\n\n  b\n\n${marker}`)
  })
  it('keeps the fix block after the body and flattens a multi-line body', () => {
    const text = rootBody({ severity: 'LOW', title: 'T', body: 'one\ntwo \`\`\`js', id: 'F3', c12: 'a'.repeat(12), fixBlock: renderFixBlock('x()', '\`\`\`') })
    expect(text).toBe(`#### F3 · LOW – T\n\n  one two \`js\n\n**Suggested fix:**\n\n\`\`\`suggested-fix-v1\nx()\n\`\`\`\n\n${marker}`)
    expect(BlockFormat.root(text)).toEqual({ severity: 'LOW', title: 'T', gist: 'one two \`js x()', block: true })
  })
  it('defangs an Azure title but not the location', () => {
    expect(rootBody({ severity: 'LOW', title: '<b> t', body: '<i>', id: 'F3', c12: 'a'.repeat(12), file: 'src/<x>.ts', markup: AZURE_MARKUP }).split('\n').slice(0, 4))
      .toEqual(['#### F3 · LOW – <\u200bb> t', '\`src/<x>.ts\`', '', '  <\u200bi>'])
  })
  it('keeps today\'s root for a severity outside the enum', () => {
    expect(rootBody({ severity: 'URGENT' as never, title: 'T', body: 'b', id: 'F3', c12: 'a'.repeat(12), file: 'a.ts' })).toBe(`**URGENT – T**\n\nb\n\n${marker}`)
  })
})

describe('thread roots on a PR', () => {
  it('posts the block and matches the same finding again by its canonical title', async () => {
    reviewerFinds([LONG])
    await run()
    expect(roots()).toHaveLength(1)
    expect(roots()[0].body.startsWith('#### F1 · HIGH – Buffer ')).toBe(true)
    push(HEAD_B)
    reviewerFinds([LONG])
    await run()
    expect(roots()).toHaveLength(1)
    expect(idsOf()).toEqual(['F1'])
    neverClosed()
  })

  it('reads an old root and a new root on one PR, each by its own format', async () => {
    fake.add({ body: `**HIGH – Pool leaks connections**\n\nConnections are never released.\n\n${buildRootMarker('F1', HEAD12, {})}`, authorIds: [ME], inline: { path: 'src/one.ts', line: 5 } })
    reviewerFinds([POOL, NULLS])
    await run()
    expect(idsOf()).toEqual(['F1', 'F2'])
    expect(rootOf('Pool leaks')[0].body.startsWith('**HIGH')).toBe(true)
    expect(rootOf('Missing null')[0].body.startsWith('#### F2 · MEDIUM – Missing null check on user')).toBe(true)

    push(HEAD_B)
    reviewerFinds([POOL, NULLS])
    await run()
    expect(idsOf()).toEqual(['F1', 'F2'])
    neverClosed()
  })

  it('a dismissed finding raised higher carries the predecessor in the meta line', async () => {
    reviewerFinds([POOL, NULLS])
    await run()
    rootOf('Missing null check')[0].resolved = true
    push(HEAD_B)
    reviewerFinds([POOL, { ...NULLS, severity: 'HIGH' }])
    await run()
    const raised = roots().find(r => parseRootMarker(r.body)?.id === 'F3')!
    expect(raised.body).toContain('#### F3 · HIGH – Missing null check on user\n\`src/two.ts:10\` · was F2 (dismissed)\n')
  })

  it('keeps today\'s root and records the fallback for an off-enum severity', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    reviewerFinds([{ ...POOL, severity: 'URGENT' as never }])
    const record = await run()
    const lines = log.mock.calls.map(c => String(c[0]))
    log.mockRestore()
    expect(roots()).toHaveLength(1)
    expect(roots()[0].body.startsWith('**URGENT – ')).toBe(true)
    expect(lines).toContain('  Thread root format: legacy (off_enum, F1)')
    expect(record!.finding_format_fallback).toBe('off_enum')
  })

  it('writes no fallback field on a normal review', async () => {
    reviewerFinds([POOL])
    const record = await run()
    expect(record!.finding_format_fallback).toBeUndefined()
  })
})
