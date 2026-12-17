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
  reply: { maxComments: 5, maxFindingReplies: 5, model: 'claude-haiku-5-5', skipDirectedElsewhere: false },
  review: {
    inlineReviews: true, inlineLowThreads: false, inlineAgentAccountId: '', inlineHide: [] as string[], inlineView: 'compact',
    maxFindings: 0, splitCheck: false, todoScan: false, effort: '', enableNitpicks: false, secondLook: false, lineNumbers: false, promptCache: false,
    targetMergeCheck: false, bundledReview: false, maxBundles: 8, cachedPassEffort: '', compactSummary: false, compactHistory: 'events',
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
const diverge = vi.hoisted(() => ({ on: false }))
vi.mock('../compact-compose.js', async importOriginal => {
  const m = await importOriginal<typeof import('../compact-compose.js')>()
  return {
    ...m,
    composeCompact: (input: Parameters<typeof m.composeCompact>[0]) => {
      const out = m.composeCompact(input)
      const edit = input.state.commits.length > 0
      return diverge.on && edit && out.event ? { ...out, event: { ...out.event, parts: `${out.event.parts} (edit render)` } } : out
    },
  }
})
vi.mock('../../prompt/loader.js', () => ({ loadPrompt: vi.fn() }))
vi.mock('../../context/fetcher.js', () => ({ fetchContext: vi.fn() }))
vi.mock('../../review/usage.js', async importOriginal => ({ ...(await importOriginal() as object), logUsageRecord: vi.fn() }))
const completeStructured = vi.fn()
vi.mock('../../llm/provider.js', () => ({ createProvider: vi.fn(() => ({ complete: vi.fn(), completeStructured })) }))

import { review } from '../../review/index.js'
import { loadPrompt } from '../../prompt/loader.js'
import { fetchContext } from '../../context/fetcher.js'
import type { ReviewObject } from '../../review/formatter.js'
import { ContentFilterError } from '../../llm/shared.js'
import { COMPACT_HEADER } from '../compact-rows.js'
import { verifyAny } from '../state.js'
import { makeFake, ME, httpErr, type Fake } from './fake-bitbucket.js'
import { parseCompletedLine } from '../compact-rows.js'
import { parseEventText } from '../../vcs/review-event.js'

const bulk = (path: string, n: number): string => [
  `diff --git a/${path} b/${path}`, 'new file mode 100644', 'index 0000000..1111111', '--- /dev/null', `+++ b/${path}`, `@@ -0,0 +1,${n} @@`,
  ...Array.from({ length: n }, (_, i) => `+export const ${path.replace(/\W/g, '_')}_${i} = ${i}`), '',
].join('\n')
const PATHS = ['src/one.ts', 'src/two.ts', 'src/three.ts']
const DIFF = PATHS.map(p => bulk(p, 120)).join('')
const FILES = PATHS.map(path => ({ path, status: 'added' }))
const delta = (path: string, line: number, added: string): string => ['diff --git a/' + path + ' b/' + path, 'index 1111111..2222222 100644', '--- a/' + path, '+++ b/' + path, `@@ -${line},1 +${line},1 @@`, '-old', `+${added}`, ''].join('\n')

type F = ReviewObject['findings'][number]
const POOL: F = { severity: 'HIGH', title: 'Pool leaks connections', file: 'src/one.ts', lines: '5', body: 'Connections are never released.' }
const NULLS: F = { severity: 'MEDIUM', title: 'Missing null check on user', file: 'src/two.ts', lines: '10', body: 'The user can be null here.' }
const TIMEOUT: F = { severity: 'LOW', title: 'Timeout is a magic number', file: 'src/two.ts', lines: '20', body: '30000 is repeated in two places.' }

const plain = { input_tokens: 100, output_tokens: 50 }
const object = (findings: F[]): ReviewObject => ({ summary: 'A reviewer summary of the change.', findings, behavioral_diff: [], production_risk: [], unresolved_questions: [], delta_stats: { resolved: 0, still_open: 1, new_findings: findings.length } })

let found: F[] = []
let judged = ''
let reply: (schema: any) => object = () => ({})

const respond = async (_system: string, user: unknown, schema: any) => {
  const p = schema?.properties ?? {}
  if (p.fixed_confirmations && !p.decisions && !p.summary) return { object: { fixed_confirmations: [] }, usage: plain }
  if (p.decisions?.items?.properties?.reason_category) {
    return {
      object: {
        decisions: [...String(user).matchAll(/\[(c\d+)\]/g)].map(m => ({ candidate_id: m[1], reason_category: 'validated', evidence: 'src/one.ts:5', note: 'ok', score: 8 })),
        summary: judged, behavioral_diff: [], production_risk: [], unresolved_questions: [], merge_confidence: 70,
        ...(p.fixed_confirmations ? { fixed_confirmations: [] } : {}),
      },
      usage: plain,
    }
  }
  if (p.through) return { object: reply(schema), usage: plain }
  if (p.summary) return { object: { ...object(found), ...(p.prior_status ? { prior_status: [] } : {}) }, usage: plain }
  if ('findings' in p) return { object: { findings: [] }, usage: plain }
  throw new Error('unexpected model call')
}
vi.spyOn(console, 'log').mockImplementation(() => {})
const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

let fake: Fake
let last: Record<string, any> | undefined
let heads = 10
const run = async (dry = false): Promise<void> => { last = (await review(fake.adapter, '7', dry, undefined, 'off')) as unknown as Record<string, any> }
const summary = () => fake.comments.filter(c => !c.parentId && !c.inline && c.body.startsWith(COMPACT_HEADER)).at(-1)!
const events = () => fake.comments.filter(c => parseEventText(c.body) !== null)
const push = (): void => { heads++; fake.hooks.head = heads.toString(16).repeat(12) + '0'.repeat(28); fake.hooks.commitDiff = () => delta('src/three.ts', 15, `x${heads}`) }
const mode = (m: 'footer' | 'events'): void => { cfg.review.compactHistory = m }
const hasHistoryLine = (b: string): boolean => /^- Review [0-9]+ · /m.test(b)
const hev = (): Record<string, any> => last!.inline.compact.history_event
const refuse = (): void => { completeStructured.mockRejectedValueOnce(new ContentFilterError({ signal: 'native_refusal', nativeFinishReason: 'refusal' })) }

beforeEach(() => {
  vi.clearAllMocks()
  completeStructured.mockReset()
  completeStructured.mockImplementation(respond)
  fake = makeFake()
  fake.hooks.diff = DIFF
  fake.hooks.files = FILES
  heads = 10
  push()
  Object.assign(cfg.review, { inlineReviews: true, inlineView: 'compact', bundledReview: false, compactSummary: false, compactHistory: 'events' })
  vi.mocked(loadPrompt).mockResolvedValue({ content: 'System prompt here', source: 'repo' } as never)
  vi.mocked(fetchContext).mockResolvedValue([])
  diverge.on = false
  found = [POOL, NULLS, TIMEOUT]
  judged = 'A judged summary that is long enough to pass.'
  reply = () => ({})
})

describe('events mode on Bitbucket', () => {
  it('E1: a first review posts one event under the summary and keeps history out of the footer', async () => {
    await run()
    expect(events()).toHaveLength(1)
    const e = events()[0]
    expect(e).toMatchObject({ parentId: summary().id, authorIds: [ME] })
    expect(e.body).toMatch(/^\*\*AI review 1\*\* · \[[0-9a-f]{7}\]\(https:\/\/bitbucket\.org\/test\/repo\/commits\/[0-9a-f]{40}\) · 3 new · 3 open$/)
    expect(hasHistoryLine(summary().body)).toBe(false)
    expect(verifyAny(summary().body, ME)?.version).toBe(2)
    expect(hev()).toEqual({ mode: 'events', status: 'posted', target: 'summary_reply', n: 1, id: String(e.id) })
    expect(last!.inline.compact.summary_url).toBe(`https://x/c/${summary().id}`)
  })

  it('E1a: the event never becomes the result url', async () => {
    await run()
    expect(last!.result_url).toBe(`https://x/c/${summary().id}`)
    expect(last!.result_url).not.toBe(`https://x/c/${events()[0].id}`)
  })

  it('E1b: footer mode posts nothing and keeps the history line', async () => {
    mode('footer')
    await run()
    expect(fake.raw.postReviewEvent).not.toHaveBeenCalled()
    expect(hasHistoryLine(summary().body)).toBe(true)
    expect(last!.inline.compact.history_event).toBeUndefined()
    expect(last!.inline.compact.summary_url).toBe(`https://x/c/${summary().id}`)
  })

  it('E2/E3: each review adds an event, a quiet one included', async () => {
    await run()
    push()
    await run()
    expect(events().map(e => parseEventText(e.body)!.n)).toEqual([1, 2])
    found = []
    push()
    await run()
    expect(events()).toHaveLength(3)
    expect(events()[2].body).toMatch(/ · no new findings · /)
    expect(hasHistoryLine(summary().body)).toBe(false)
  })

  it('E4: a no-change refresh and a notice each post one label event', async () => {
    await run()
    push()
    fake.hooks.commitDiff = () => ''
    await run()
    expect(events()).toHaveLength(2)
    expect(events()[1].body).toMatch(/ · no reviewable changes · not re-reviewed$/)
    push()
    refuse()
    await run()
    expect(events()).toHaveLength(3)
    expect(events()[2].body).toMatch(/ · review not completed \(content filter\)$/)
  })

  it('E5d: an event POST timeout is uncertain, never resent, and the next run on the head is a dedup', async () => {
    await run()
    fake.hooks.failPost = (_n, kind) => (kind === 'event' ? Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) : undefined)
    push()
    await run()
    expect(hev()).toMatchObject({ status: 'uncertain', n: 2 })
    expect(last!.action).toBe('RE_REVIEW')
    expect(events()).toHaveLength(1)
    const before = fake.raw.postReviewEvent.mock.calls.length
    await run()
    expect(fake.raw.postReviewEvent.mock.calls.length).toBe(before)
    expect(last!.inline.compact.history_event).toBeUndefined()
  })

  it('E5e: a 4xx POST is refused and changes nothing else', async () => {
    fake.hooks.failPost = (_n, kind) => (kind === 'event' ? httpErr(403) : undefined)
    await run()
    expect(hev()).toMatchObject({ status: 'failed', reason: 'refused' })
    expect(last!.action).toBe('REVIEW')
    expect(last!.inline.outcome).toBe('written')
  })

  it('E5f: a failed lookup posts nothing', async () => {
    const { ReviewEventLookupError } = await import('../../vcs/adapter.js')
    fake.hooks.eventLookupError = new ReviewEventLookupError('boom')
    await run()
    expect(hev()).toMatchObject({ status: 'failed', reason: 'lookup', n: 1 })
    expect(events()).toHaveLength(0)
  })

  it('E5g: an uncertain summary edit posts no event, and the next run posts that number once', async () => {
    await run()
    push()
    fake.hooks.failEdit = n => (n === 2 ? httpErr() : undefined)
    await run()
    expect(hev()).toEqual({ mode: 'events', status: 'not_written', target: 'summary_reply' })
    expect(events()).toHaveLength(1)
    fake.hooks.failEdit = undefined
    await run()
    expect(events().map(e => parseEventText(e.body)!.n)).toEqual([1, 2])
  })

  it('E6a: a dedup run that answers a question posts no event', async () => {
    await run()
    const sent = fake.raw.postReviewEvent.mock.calls.length
    fake.add({ parentId: summary().id, body: '@review-bot why F1?', authorIds: ['dev'] })
    reply = (schema: any) => ({ through: (schema.properties.through.enum as string[]).at(-1)!, text: 'Because.', decisions: [] }) as never
    await run()
    expect(fake.raw.postReviewEvent.mock.calls.length).toBe(sent)
    expect(last!.inline.compact.history_event).toBeUndefined()
    expect(fake.comments.some(c => c.body.includes('Because.'))).toBe(true)
  })

  it('E6c/d/e: a human reply to an event is a summary question, and the prompt never shows the event', async () => {
    await run()
    const ev = events()[0]
    const human = fake.add({ parentId: ev.id, body: '@review-bot what is this line?', authorIds: ['dev'] })
    let prompt = ''
    completeStructured.mockImplementation(async (system: string, user: unknown, schema: any) => {
      if (schema?.properties?.through) {
        prompt = String(user)
        return { object: { through: (schema.properties.through.enum as string[]).at(-1)!, text: 'It is the history line.', decisions: [] }, usage: plain }
      }
      return respond(system, user, schema)
    })
    await run()
    expect(prompt).toContain('what is this line?')
    expect(prompt).not.toContain('AI review')
    const answer = fake.comments.find(c => c.body.includes('It is the history line.'))!
    expect(answer.parentId).toBe(summary().id)
    expect(verifyAny(summary().body, ME)?.state.n).toBe(1)
    expect(human).toBeGreaterThan(ev.id)
  })

  it('E7a: footer to events drops the footer lines without a back-fill', async () => {
    mode('footer')
    await run()
    push()
    await run()
    expect(hasHistoryLine(summary().body)).toBe(true)
    mode('events')
    push()
    await run()
    expect(hasHistoryLine(summary().body)).toBe(false)
    expect(events().map(e => parseEventText(e.body)!.n)).toEqual([3])
  })

  it('E7b: events back to footer leaves the old events and writes only the new line', async () => {
    await run()
    push()
    await run()
    mode('footer')
    push()
    await run()
    expect(summary().body.match(/^- Review [0-9]+ · /gm)).toEqual(['- Review 3 · '])
    expect(events()).toHaveLength(2)
  })

  it('E8: a recreated summary gets the event under the new root', async () => {
    await run()
    push()
    const oldRoot = summary()
    fake.hooks.failEdit = n => {
      if (n !== 2) return undefined
      fake.comments.splice(fake.comments.indexOf(oldRoot), 1)
      return httpErr(404)
    }
    await run()
    expect(summary().id).not.toBe(oldRoot.id)
    const e = events().find(c => c.parentId === summary().id)
    expect(e).toBeDefined()
    expect(parseEventText(e!.body)!.n).toBe(2)
  })

  it('E9: a dry run posts nothing and records dry_run', async () => {
    await run()
    const before = fake.comments.length
    push()
    await run(true)
    expect(fake.comments.length).toBe(before)
    expect(hev()).toMatchObject({ status: 'dry_run', n: 2 })
  })

  it('E10: a notice in events mode keeps the completed count, and the next run continues from it', async () => {
    await run()
    push()
    refuse()
    await run()
    expect(parseCompletedLine(summary().body)).toBe(1)
    push()
    await run()
    expect(last!.review_number).toBe(2)
    expect(last!.action).toBe('RE_REVIEW')
    push()
    refuse()
    await run()
    expect(parseCompletedLine(summary().body)).toBe(3)
  })

  it('E12: an adapter without the method keeps the history in the footer', async () => {
    delete (fake.raw as Record<string, unknown>).postReviewEvent
    await run()
    expect(hasHistoryLine(summary().body)).toBe(true)
    expect(warn.mock.calls.some(c => String(c[0]).includes('not supported by this VCS'))).toBe(true)
    expect(hev()).toEqual({ mode: 'footer', status: 'unsupported' })
  })

  it('E13: events, then footer with a notice: the count survives and the next review continues', async () => {
    await run()
    push()
    await run()
    push()
    await run()
    mode('footer')
    push()
    refuse()
    await run()
    expect(summary().body).toMatch(/^- Review 4 · [0-9a-f]{7} · review not completed \(content filter\)$/m)
    expect(parseCompletedLine(summary().body)).toBe(3)
    push()
    await run()
    expect(last!.review_number).toBe(4)
    expect(last!.action).toBe('RE_REVIEW')
  })

  it('E14: footer to events with a notice: the second notice carries the count', async () => {
    mode('footer')
    await run()
    push()
    await run()
    push()
    refuse()
    await run()
    expect(parseCompletedLine(summary().body)).toBeUndefined()
    mode('events')
    push()
    refuse()
    await run()
    expect(parseCompletedLine(summary().body)).toBe(2)
    push()
    await run()
    expect(last!.review_number).toBe(3)
  })

  it('E15: a never-toggled footer PR never writes a count line', async () => {
    mode('footer')
    await run()
    push()
    await run()
    push()
    refuse()
    await run()
    push()
    await run()
    push()
    refuse()
    await run()
    expect(parseCompletedLine(summary().body)).toBeUndefined()
  })

  it('E16: a refused checkpoint edit still posts the event once, for the created body', async () => {
    fake.hooks.failEdit = n => (n === 1 ? httpErr(403) : undefined)
    await run()
    expect(last!.inline.outcome).toBe('written')
    expect(last!.inline.completed).toBe(false)
    expect(events()).toHaveLength(1)
    expect(parseEventText(events()[0].body)!.n).toBe(1)
  })

  it('E17: a timed-out checkpoint edit posts the event once and the next run never repeats the number', async () => {
    fake.hooks.failEdit = n => (n === 1 ? httpErr() : undefined)
    await run()
    expect(last!.inline.outcome).toBe('write_uncertain')
    expect(events()).toHaveLength(1)
    fake.hooks.failEdit = undefined
    await run()
    expect(events().map(e => parseEventText(e.body)!.n)).toEqual([1, 2])
  })
})

describe('events mode on Bitbucket: landed body and seeded events', () => {
  const nextHead = (): string => { push(); return fake.hooks.head.slice(0, 7) }
  const seed = (c7: string, o: { parentId?: number; authorIds?: string[]; n?: number; url?: string } = {}): number => fake.add({
    parentId: o.parentId ?? summary().id, authorIds: o.authorIds ?? [ME],
    body: `**AI review ${o.n ?? 2}** · [${c7}](${o.url ?? `https://bitbucket.org/test/repo/commits/${c7}`}) · 3 new · 3 open`,
  })

  it('E5a: an event seeded by the agent is found, not reposted', async () => {
    await run()
    const id = seed(nextHead())
    await run()
    expect(events()).toHaveLength(2)
    expect(hev()).toMatchObject({ status: 'exists', id: String(id) })
  })

  it('E5b: the same line from a human is ignored', async () => {
    await run()
    seed(nextHead(), { authorIds: ['dev'] })
    await run()
    expect(events()).toHaveLength(3)
    expect(hev().status).toBe('posted')
  })

  it('E5c: an event under another parent does not match', async () => {
    await run()
    const other = fake.add({ body: 'unrelated root', authorIds: ['dev'] })
    seed(nextHead(), { parentId: other })
    await run()
    expect(hev().status).toBe('posted')
  })

  it('E6f: a reply to an event cannot borrow an F id from the event text', async () => {
    await run()
    const c7 = 'abcdef0'
    const ev = seed(c7, { n: 7, url: `https://bitbucket.org/test/F1-app/commits/${c7}` })
    fake.add({ parentId: ev, body: '@review-bot this is intended', authorIds: ['dev'] })
    reply = (schema: any) => {
      const through = (schema.properties.through.enum as string[]).at(-1)!
      return { through, text: 'Noted.', decisions: [{ id: 'F1', action: 'ignore', comment_id: through, quote: 'this is intended', matched_by: 'context' }] } as never
    }
    await run()
    const d = last!.inline.compact.decisions.find((x: any) => x.id === 'F1')
    expect(d).toMatchObject({ accepted: false, reason: 'd2' })
  })

  it('E16 variant: when the edit render differs, the event follows the create body that landed', async () => {
    diverge.on = true
    fake.hooks.failEdit = n => (n === 1 ? httpErr(403) : undefined)
    await run()
    expect(events()).toHaveLength(1)
    expect(events()[0].body).toMatch(/ · 3 new · 3 open$/)
    expect(events()[0].body).not.toContain('edit render')
  })

  it('E17 variant: the same after a timed-out checkpoint edit', async () => {
    diverge.on = true
    fake.hooks.failEdit = n => (n === 1 ? httpErr() : undefined)
    await run()
    expect(last!.inline.outcome).toBe('write_uncertain')
    expect(events()[0].body).not.toContain('edit render')
  })

  it('a successful checkpoint edit reports the edit body', async () => {
    diverge.on = true
    await run()
    expect(events()[0].body).toMatch(/ · 3 new · 3 open \(edit render\)$/)
  })
})
