import { describe, it, expect, vi } from 'vitest'

vi.hoisted(() => { process.env.ANTHROPIC_API_KEY ??= 'test-key' })

import { composeCompact, STEP, type CompactInput } from '../compact-compose.js'
import { COMPLETED_PREFIX, historyWithCounts, parseCompactBody, parseCompletedLine, type Finding } from '../compact-rows.js'
import { dropEvents } from '../history.js'
import { historyLine } from '../rows.js'
import { verifyAny } from '../state.js'
import type { MarkedComment, MarkedThread } from '../../vcs/adapter.js'

const A = 'a1b2c3d4e5f6'
const ADO = { history: 'details', state: 'hidden' } as const
const base = (over: Partial<CompactInput>): CompactInput => ({
  findings: [], ledger: { ids: 0, seen: 0, dropped: 0 }, history: [], historyText: '1 new · 1 open', head12: A, baseDefault: A, state: { n: 1, commits: [A] }, agentId: 'acc-1', ...over,
})
const row = (k: number, over: Partial<Finding> = {}): Finding => ({
  id: `F${k}`, k, severity: 'HIGH', found: 1, status: 'open', title: `Problem ${k}`, file: `src/m${k}/file.ts`, lines: '10', base: A, opened: A, body: `Explanation ${k}.`, ...over,
})
const line = (n: number): string => historyLine(n, 'a1b2c3d', '1 new · 1 open')
const lines = (from: number, to: number): string[] => Array.from({ length: to - from + 1 }, (_, i) => line(from + i))
const compose = (over: Partial<CompactInput>, findings: Finding[] = [row(1)]) => composeCompact(base({ findings, ledger: { ids: findings.length, seen: 0, dropped: 0 }, ...over }))
const historyLines = (body: string): string[] => body.match(/^- Review [0-9]+ · .*$/gm) ?? []

describe('events mode composer', () => {
  it('writes no history line and labels the footer Review details', () => {
    const parked = Array.from({ length: 22 }, (_, i) => row(i + 1))
    const out = compose({ events: true }, parked)
    expect(historyLines(out.body)).toEqual([])
    expect(out.body).toContain('**Review details**')
    expect(out.body).not.toContain('Review history')
    const ado = compose({ events: true, footer: ADO }, parked)
    expect(ado.body).toContain('<details><summary>Review details</summary>')
  })

  it('with nothing to hold, Bitbucket keeps the rule and the state and Azure only the state', () => {
    const bb = compose({ events: true })
    expect(bb.body).toMatch(/\n\n---\n\n\*inline-state v2 /)
    expect(bb.body).not.toContain('Review details')
    const ado = compose({ events: true, footer: ADO })
    expect(ado.body).not.toContain('<details><summary>Review details')
    expect(ado.body.trimEnd().split('\n').pop()).toMatch(/^\[\/\/\]: # \(inline-state v2 /)
    expect(verifyAny(bb.body, 'acc-1')?.version).toBe(2)
    expect(verifyAny(ado.body, 'acc-1')?.version).toBe(2)
  })

  it('never uses trim step 1, even over budget', () => {
    const heavy = Array.from({ length: 20 }, (_, i) => row(i + 1, { file: `src/${'d'.repeat(1300)}/m${i}.ts`, body: 'b'.repeat(480) }))
    const out = compose({ events: true, history: lines(1, 19), state: { n: 20, commits: [A] } }, heavy)
    expect(out.trim.steps).not.toContain(STEP.history)
    expect(out.trim.steps.length).toBeGreaterThan(0)
  })

  it('the event counts equal what the written summary shows, also when rows are parked', () => {
    const many = Array.from({ length: 24 }, (_, i) => row(i + 1, { file: `src/${'d'.repeat(300)}/m${i}.ts`, body: 'b'.repeat(400) }))
    for (const footer of [undefined, ADO]) {
      const out = compose({ events: true, ...(footer ? { footer } : {}), historyText: '24 new · 24 open', untracked: 2 }, many)
      expect(out.event!.parts).toBe(historyWithCounts('24 new · 24 open', out.cap.shown, out.cap.parked.length, out.cap.untracked))
      const parsed = parseCompactBody(out.body)
      expect(out.body.match(/^#### F\d+/gm)).toHaveLength(out.cap.shown)
      expect(out.cap.parked.length).toBeGreaterThan(0)
      expect(parsed.parked).toEqual(out.cap.parked)
    }
  })

  it('a refresh carries no event, and footer mode still reports one without changing the body', () => {
    expect(compose({ refresh: true, history: lines(1, 1) }).event).toBeUndefined()
    const footer = compose({ history: lines(1, 1), state: { n: 2, commits: [A] } })
    expect(footer.event).toEqual({ n: 2, c7: 'a1b2c3d', parts: '1 new · 1 open' })
    expect(historyLines(footer.body)).toHaveLength(2)
  })

  it('footer and events renders of a small input give the same parts', () => {
    expect(compose({ events: true }).event).toEqual(compose({}).event)
  })

  it('an input that parks rows in footer mode but fits in events mode gives each its own counts', () => {
    const wide = Array.from({ length: 12 }, (_, i) => row(i + 1, { file: `src/${'d'.repeat(900)}/m${i}.ts`, body: 'b'.repeat(480) }))
    const history = lines(1, 20).map(l => l + ' ' + 'x'.repeat(150))
    const f = compose({ history, state: { n: 21, commits: [A] }, historyText: '12 new · 12 open' }, wide)
    const e = compose({ events: true, history, state: { n: 21, commits: [A] }, historyText: '12 new · 12 open' }, wide)
    expect(f.event!.parts).toBe(historyWithCounts('12 new · 12 open', f.cap.shown, f.cap.parked.length, f.cap.untracked))
    expect(e.event!.parts).toBe(historyWithCounts('12 new · 12 open', e.cap.shown, e.cap.parked.length, e.cap.untracked))
    expect(e.cap.shown).toBeGreaterThanOrEqual(f.cap.shown)
  })
})

describe('completed line', () => {
  const notice = (over: Partial<CompactInput>) => compose({ notice: true, completed: 7, historyText: 'review not completed (content filter)', ...over }, [])
  const has = (out: { body: string }): boolean => parseCompletedLine(out.body) !== undefined

  it('events mode: a notice with N above 1 carries the count, a first notice and a normal review do not', () => {
    const out = notice({ events: true, state: { n: 4, commits: [A] } })
    expect(parseCompletedLine(out.body)).toBe(7)
    expect(out.body).toContain(`${COMPLETED_PREFIX}7`)
    expect(verifyAny(out.body, 'acc-1')?.version).toBe(2)
    expect(has(notice({ events: true }))).toBe(false)
    expect(has(compose({ events: true, completed: 3, state: { n: 4, commits: [A] } }))).toBe(false)
  })

  it('footer mode: complete history writes no line, so the body is as before', () => {
    const withCompleted = notice({ history: lines(1, 3), state: { n: 4, commits: [A] } })
    const without = notice({ history: lines(1, 3), state: { n: 4, commits: [A] }, completed: undefined })
    expect(has(withCompleted)).toBe(false)
    expect(withCompleted.body).toBe(without.body)
  })

  it('footer mode: history that starts after an events period writes the line', () => {
    expect(parseCompletedLine(notice({ history: lines(11, 11), state: { n: 12, commits: [A] }, completed: 10 }).body)).toBe(10)
  })

  it('footer mode: more than 20 reviews writes the line', () => {
    expect(parseCompletedLine(notice({ history: lines(1, 25), state: { n: 26, commits: [A] }, completed: 25 }).body)).toBe(25)
  })

  it('footer mode: a step-1 trim to 5 lines writes the line', () => {
    const heavy = Array.from({ length: 20 }, (_, i) => row(i + 1, { file: `src/${'d'.repeat(900)}/m${i}.ts`, body: 'b'.repeat(480) }))
    const out = compose({ notice: true, completed: 19, history: lines(1, 19).map(l => l + ' ' + 'x'.repeat(150)), state: { n: 20, commits: [A] } }, heavy)
    expect(out.trim.steps).toContain(STEP.history)
    expect(parseCompletedLine(out.body)).toBe(19)
  })

  it('is absent without a completed value and for N = 1', () => {
    expect(has(notice({ events: true, completed: undefined, state: { n: 4, commits: [A] } }))).toBe(false)
    expect(has(notice({ state: { n: 1, commits: [A] } }))).toBe(false)
  })

  it('parseCompletedLine reads only the exact line', () => {
    expect(parseCompletedLine(`x\n${COMPLETED_PREFIX}12\ny`)).toBe(12)
    expect(parseCompletedLine(`${COMPLETED_PREFIX}1234567`)).toBeUndefined()
    expect(parseCompletedLine(`- ${COMPLETED_PREFIX}1`)).toBeUndefined()
    expect(parseCompletedLine('')).toBeUndefined()
  })
})

describe('dropEvents', () => {
  const ME = ['acc-1']
  const isAgent = (ids: readonly string[]): boolean => ids.includes('acc-1')
  const EVENT = '**AI review 2** · [a1b2c3d](https://bitbucket.org/w/r/commits/a1b2c3d) · 1 new · 1 open'
  const c = (id: string, body: string, parentId: string | undefined, authorIds: string[]): MarkedComment => ({ id, seq: Number(id), body, author: 'x', authorIds, createdOn: '', ...(parentId ? { parentId } : {}) })
  const thread = (comments: MarkedComment[]): MarkedThread => ({ root: { ...c('1', 'root', undefined, ME), url: 'u' }, resolved: false, comments })

  it('drops trusted direct parseable children and re-parents replies to them', () => {
    const t = thread([c('2', EVENT, '1', ME), c('3', 'human question', '2', ['dev']), c('4', 'other', '1', ['dev'])])
    const out = dropEvents(t, isAgent)
    expect(out.comments.map(x => [x.id, x.parentId])).toEqual([['3', '1'], ['4', '1']])
  })

  it('keeps an untrusted look-alike, a nested one and an answer', () => {
    const t = thread([c('2', EVENT, '1', ['dev']), c('3', 'text', '1', ME), c('4', EVENT, '3', ME), c('5', 'Yes.\n\n*Answer on summary | through 2*', '1', ME)])
    expect(dropEvents(t, isAgent)).toBe(t)
  })

  it('returns the same object when there are no events', () => {
    const t = thread([c('2', 'hello', '1', ['dev'])])
    expect(dropEvents(t, isAgent)).toBe(t)
  })
})
