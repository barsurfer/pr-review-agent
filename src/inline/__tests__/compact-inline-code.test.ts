import { describe, it, expect, vi } from 'vitest'

vi.hoisted(() => { process.env.ANTHROPIC_API_KEY ??= 'test-key' })
vi.mock('../../llm/provider.js', () => ({ createProvider: vi.fn() }))
vi.mock('../../review/client.js', () => ({ getReplyPrompt: () => 'reply prompt' }))
import { gateDecisions, runCompactSummaryReplies, sentences, type RawDecision } from '../compact-replies.js'
import { createProvider } from '../../llm/provider.js'
import type { Finding } from '../compact-rows.js'
import type { ThreadView, Question } from '../replies.js'

const BASE = 'a1b2c3d4e5f6'
const row = (id: string, k: number, title: string, file: string): Finding => ({ id, k, severity: 'HIGH', found: 1, status: 'open', title, file, lines: '10', base: BASE, body: 'b' })
const rows: Finding[] = [
  row('F1', 1, 'Date value overwritten by the backend', 'src/form/date.ts'),
  row('F3', 3, 'Timeout is a magic number', 'src/net/client.ts'),
  row('F5', 5, 'Config cache never expires', 'src/cache/config-cache.ts'),
]
const q = (body: string): Question => ({ id: '10', seq: 10, author: 'Jane Doe', body, createdOn: '' })
const view = (body: string): ThreadView => ({
  target: 'summary', rootId: '1', rootBody: '', comments: [{ id: '10', seq: 10, body, author: 'Jane Doe', authorIds: ['dev'], createdOn: '' }],
  questions: [q(body)], pending: [q(body)], used: 0, noted: false,
})
const raw = (id: string, quote: string, matched_by = 'id'): RawDecision => ({ id, action: 'ignore', comment_id: '10', matched_by, quote })
const gate = (body: string, ...decisions: RawDecision[]) => gateDecisions({ raw: decisions, view: view(body), throughId: '10', findings: rows, isAgent: () => false })
const reasons = (body: string, ...decisions: RawDecision[]): string[] => gate(body, ...decisions).log.map(l => l.reason)

const PROD = 'F1 is intended because the backend rewrites the field on every update (`if (o.isDate && o.controlsDue) { ... o.value = t.due?.format(...) }`). Sending it would be discarded.'

describe('code operators do not trip the d4 veto, prose still does', () => {
  it('T01 prod-shaped comment records F1 (a three-sentence quote on main splitting) and F5', () => {
    const body = `${PROD}\n\nF5 is intended because the cache is cleared on shutdown.`
    const out = gate(body, raw('F1', PROD), raw('F5', 'F5 is intended because the cache is cleared on shutdown.'))
    expect(out.log.map(l => l.reason)).toEqual(['ok', 'ok'])
    expect(out.applied.map(a => a.id)).toEqual(['F1', 'F5'])
  })

  it.each([
    ['T02 ?.', 'F3 is intended because `a?.b` is safe.'],
    ['T03 ??', 'F3 is intended because `a ?? b` is the default.'],
    ['T04 ?:', 'F3 is intended because `a ?: b` is the default.'],
    ['T05 if (', 'F3 is intended because of `if (x) y`.'],
    ['T06 ?[ and ?(', 'F3 is intended because `a?.[0]`, `f?.(x)` are guarded.'],
  ])('%s in code does not veto', (_n, s) => {
    expect(reasons(s, raw('F3', s))).toEqual(['ok'])
  })

  it.each([
    ['T07 question', 'Should we ignore F3?'],
    ['T08 short question', 'Ignore F3?'],
    ['T09 maybe', 'F3 is maybe intended.'],
    ['T10 if the cache is warm', 'If the cache is warm, skip F3.'],
    ['T11 unless', 'Skip F3 unless the timeout changes.'],
    ['T12 negation', 'Do not ignore F3.'],
    ['T13 question next to code', 'Is `a?.b` intended for F3?'],
    ['T14 hedge next to code', 'F3 is maybe intended because `x`.'],
  ])('%s still vetoes', (_n, s) => {
    expect(reasons(s, raw('F3', s))).toEqual(['d4'])
  })

  it('T15 escaped backtick does not hide a negation', () => {
    const s = 'F3 is intended for \\`x, do not ignore F3 with `y`.'
    expect(reasons(s, raw('F3', s))).toEqual(['d4'])
  })

  it('T16 a path ending in a backslash does not hide a negation', () => {
    const s = 'For `C:\\`, do not ignore F3 with `x`.'
    expect(reasons(s, raw('F3', s))).toEqual(['d4'])
  })

  it('T17 a span over a hard wrap does not hide a question', () => {
    const body = 'For `foo\nbar`, should we ignore F3? See `x`.'
    expect(reasons(body, raw('F3', 'bar`, should we ignore F3?'))).toEqual(['d4'])
  })

  it('T18 link titles holding a backtick do not hide a negation', () => {
    const s = 'See [a](a.md "literal `"), do not ignore F3 per [b](b.md "literal `").'
    expect(reasons(s, raw('F3', s))).toEqual(['d4'])
  })

  it('T19 list items: a question in the second item vetoes it', () => {
    const body = '- F3 is intended for `x\n- Should we ignore F3? See `y`.'
    expect(reasons(body, raw('F3', '- Should we ignore F3?'))).toEqual(['d4'])
  })

  it('T20 a question inside a four-backtick fence is never recorded (d3, as on main)', () => {
    const body = '````\nShould we ignore F3?\n````\nF3 is intended.\n````'
    expect(reasons(body, raw('F3', 'Should we ignore F3?'))).toEqual(['d3'])
  })

  it('T21 a fenced block around a decision behaves as on main', () => {
    const body = 'F3 is intended.\n```\nif (a?.b) { x. y }\n```'
    expect(sentences(body)).toEqual(['F3 is intended.'])
    expect(reasons(body, raw('F3', 'F3 is intended.'))).toEqual(['ok'])
  })

  it('T22 a comment with no code splits and gates as on main', () => {
    expect(sentences('Should we? F3 is intended.')).toEqual(['Should we?', 'F3 is intended.'])
    expect(sentences('@review-bot @other We keep it. Should we?\n> quoted. line\nLast one')).toEqual(['We keep it.', 'Should we?', 'Last one'])
    expect(reasons('Should we? F3 is intended.', raw('F3', 'F3 is intended.'))).toEqual(['ok'])
  })

  it('T23 sentence splitting is unchanged inside code', () => {
    expect(sentences('Use `a. b` here. Next')).toEqual(['Use `a.', 'b` here.', 'Next'])
  })

  it('T24 residual risk: prose that literally holds "?(" or "if (" is not vetoed', () => {
    const q = 'Is F3 intended?(see below)'
    const c = 'if (the cache is warm) ignore F3.'
    expect(reasons(q, raw('F3', q))).toEqual(['ok'])
    expect(reasons(c, raw('F3', c))).toEqual(['ok'])
  })

  it.each([
    ['T26 mark as ignored', 'Do not mark F3 as ignored just because we use'],
    ['T27 can we', 'Can we ignore F3 given'],
    ['T28 not convinced', "I'm not convinced F3 is a false positive just because we use"],
  ])('%s vetoes with and without code', (_n, s) => {
    expect(reasons(s + ' it.', raw('F3', s + ' it.'))).toEqual(['d4'])
    expect(reasons(s + ' `a?.b`.', raw('F3', s + ' `a?.b`.'))).toEqual(['d4'])
  })

  it.each([
    ['T29 does not need to', 'F3 is intended because the cache does not need to be cleared.'],
    ['T30 never call', 'F3 is intended: we never call it twice.'],
    ['T31 scan weights', 'F3 is intended, we scan weights once.'],
  ])('%s still records', (_n, s) => {
    expect(reasons(s, raw('F3', s))).toEqual(['ok'])
  })

  it('T25 end to end: the prod-shaped reply records F1 and writes the Marked line', async () => {
    const complete = vi.fn(async () => ({ object: { through: '10', text: '', decisions: [raw('F1', PROD, 'id')] }, usage: { input_tokens: 1, output_tokens: 1 } }))
    vi.mocked(createProvider).mockReturnValue({ completeStructured: complete } as unknown as ReturnType<typeof createProvider>)
    const out = await runCompactSummaryReplies({ apiKey: 'k', model: 'm', maxRetries: 0, diff: '', head12: BASE, view: view(PROD), findings: rows, isAgent: () => false })
    expect(complete).toHaveBeenCalledTimes(1)
    expect(out.decisions.map(d => d.id)).toEqual(['F1'])
    expect(out.answer?.text).toContain('Marked F1 as ignored.')
  })
})
