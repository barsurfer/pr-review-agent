import { describe, it, expect } from 'vitest'
import { STEP, composeCompact, type CompactInput } from '../compact-compose.js'
import { parseCompactBody, validateV2, type Finding } from '../compact-rows.js'
import { verifyAny } from '../state.js'
import { COMMENT_BUDGET } from '../../review/suggested-fix.js'

const A = 'a1b2c3d4e5f6'
const ADO = { history: 'details', state: 'hidden' } as const

const base = (over: Partial<CompactInput>): CompactInput => ({
  findings: [], ledger: { ids: 0, seen: 0, dropped: 0 }, history: [], historyText: '1 new', head12: A, baseDefault: A, state: { n: 1, commits: [A] }, agentId: 'acc-1', ...over,
})
const row = (k: number, severity: Finding['severity'], over: Partial<Finding> = {}): Finding => ({
  id: `F${k}`, k, severity, found: 1, status: 'open', title: `Problem number ${k} in the module`, file: `src/m${k}/file.ts`, lines: '10', base: A, opened: A, body: `Explanation of problem ${k}.`, ...over,
})
const ids = (n: number): { ids: number; seen: number; dropped: number } => ({ ids: n, seen: 0, dropped: 0 })
const longPath = (k: number, n: number): string => `src/${'d'.repeat(n)}/m${k}.ts`
const blocks = (body: string): string[] => body.match(/^#### F\d+/gm) ?? []
const lastLine = (body: string): string => body.trimEnd().split('\n').pop()!
const LEAD = 'Short lead sentence here.'

const check = (c: ReturnType<typeof composeCompact>) => {
  expect(c.body.length).toBeLessThanOrEqual(COMMENT_BUDGET)
  expect(verifyAny(c.body, 'acc-1')?.version).toBe(2)
  const p = parseCompactBody(c.body)
  expect(validateV2(p)).toBeNull()
  return p
}

const heavy = (n: number, pathLen: number, severity: Finding['severity'] = 'HIGH', over: Partial<Finding> = {}, from = 1): Finding[] =>
  Array.from({ length: n }, (_, i) => row(from + i, severity, { file: longPath(from + i, pathLen), body: 'b'.repeat(480), ...over }))
const closedRows = (n: number, from: number, over: Partial<Finding> = {}): Finding[] =>
  Array.from({ length: n }, (_, i) => row(from + i, 'MEDIUM', { status: 'fixed', closed: 2, evidence: 'if (ok) return', body: undefined, ...over }))
const ignoredRows = (n: number, from: number, over: Partial<Finding> = {}): Finding[] =>
  Array.from({ length: n }, (_, i) => row(from + i, 'MEDIUM', { status: 'ignored', closed: 2, by: 'Jane Doe', reason: 'By design here.', body: undefined, ...over }))
const run = (findings: Finding[], over: Partial<CompactInput> = {}) => composeCompact(base({ findings, ledger: ids(Math.max(...findings.map(f => f.k))), ...over }))

describe('trim ladder', () => {
  it('an under-budget comment is not trimmed', () => {
    const out = run(heavy(20, 100))
    expect(out.trim).toEqual({ steps: [], retired: [] })
  })

  it('step 1: the history is cut to 5 lines', () => {
    const history = Array.from({ length: 19 }, (_, i) => `- Review ${i + 1} · a1b2c3d · ${'x'.repeat(150)}`)
    const out = run(heavy(20, 900), { history, state: { n: 20, commits: [A] } })
    expect(out.trim.steps).toEqual([STEP.history])
    expect(out.body.match(/^- Review /gm)).toHaveLength(5)
    check(out)
  })

  it('step 2: the notes of fixed rows go first, oldest first', () => {
    const out = run([...heavy(20, 850), ...closedRows(12, 21, { body: 'c'.repeat(480) })])
    expect(out.trim.steps).toEqual([STEP.notesFixed])
    expect(blocks(out.body)).toHaveLength(20)
    check(out)
    const left = out.body.match(/^- F\d+: c/gm) ?? []
    expect(left.length).toBeLessThan(12)
  })

  it('step 3: then the notes of ignored rows', () => {
    const out = run([...heavy(20, 800), ...ignoredRows(12, 21, { body: 'c'.repeat(480) })])
    expect(out.trim.steps).toEqual([STEP.notesIgnored])
    check(out)
  })

  it('step 4: old fixed rows collapse into a count before any open text is touched', () => {
    const out = run([...heavy(20, 900), ...closedRows(30, 21)])
    expect(out.trim.steps).toEqual([STEP.retireFixed])
    expect(out.body).toMatch(/^- \d+ older fixed findings not listed$/m)
    expect(out.collapsed).toBeGreaterThan(0)
    expect(out.trim.retired[0]).toBe('F21')
    expect(blocks(out.body)).toHaveLength(20)
    expect(out.body).toContain('b'.repeat(480))
    check(out)
  })

  it('step 7: LOW explanations shrink to their first sentence and stay shortened on the next read', () => {
    const body = `${LEAD} ${'b'.repeat(460)}`
    const out = run([...heavy(20, 950, 'LOW', { body }), ...ignoredRows(6, 21)])
    expect(out.trim.steps).toEqual([STEP.shortLow])
    const p = check(out)
    const cut = p.findings.filter(f => f.severity === 'LOW' && f.body === LEAD)
    expect(cut.length).toBeGreaterThan(0)
    expect(cut.length).toBeLessThan(20)
    const again = run(p.findings, { ledger: p.ledger, state: { n: 2, commits: [A] }, retired: p.retired })
    expect(again.trim.steps).toEqual([])
    expect(parseCompactBody(again.body).findings.filter(f => f.body === LEAD)).toHaveLength(cut.length)
  })

  it('step 8: MEDIUM explanations follow once every LOW one is short', () => {
    const body = `${LEAD} ${'b'.repeat(460)}`
    const out = run([...heavy(10, 1000, 'MEDIUM', { body }), ...heavy(10, 1000, 'LOW', { body }, 11), ...ignoredRows(30, 21)])
    expect(out.trim.steps).toEqual([STEP.shortLow, STEP.shortMedium])
    const p = check(out)
    expect(p.findings.filter(f => f.severity === 'LOW' && f.body === LEAD)).toHaveLength(10)
    expect(p.findings.filter(f => f.severity === 'MEDIUM' && f.body === LEAD).length).toBeGreaterThan(0)
  })

  it('step 9: old ignored rows collapse into a count after the explanations', () => {
    const out = run([...heavy(20, 1300, 'HIGH', { body: 'Short.' }), ...ignoredRows(40, 21)])
    expect(out.trim.steps).toEqual([STEP.retireIgnored])
    expect(out.body).toMatch(/^- \d+ older ignored findings not listed$/m)
    check(out)
  })

  it('step 10: the notes of parked rows go lowest-ranked first', () => {
    const out = run([...heavy(20, 900), ...heavy(8, 10, 'LOW', {}, 21)])
    expect(out.trim.steps).toEqual([STEP.notesParked])
    expect(out.cap.parked).toHaveLength(8)
    check(out)
  })

  it('T1 and T2: parked blocks lose their notes when parking alone cannot fit', () => {
    const out = run(heavy(20, 1300))
    expect(out.trim.steps).toEqual([STEP.parkMore, STEP.dropParkedNotes])
    expect(out.cap.parked.length).toBeGreaterThan(0)
    expect(out.cap.shown + out.cap.parked.length).toBe(20)
    const p = check(out)
    expect(p.findings).toHaveLength(20)
    expect(p.findings.filter(f => out.cap.parked.includes(f.id)).every(f => f.body === undefined)).toBe(true)
  })

  it('T3: then parked rows are retired, lowest-ranked first, and counted as untracked', () => {
    const out = run(heavy(20, 2000))
    expect(out.trim.steps).toEqual([STEP.parkMore, STEP.dropParkedNotes, STEP.retireParked])
    expect(out.trim.retired).toContain('F20')
    expect(out.cap.untracked).toBe(out.trim.retired.length)
    expect(out.body).toContain(`${out.cap.parked.length + out.cap.untracked} more finding`)
    expect(check(out).ledger.ids).toBe(20)
  })

  it('many long-path HIGHs, parked rows and old closed rows end under the budget on both platforms', () => {
    for (const footer of [undefined, ADO]) {
      const out = run([...heavy(60, 1500), ...closedRows(40, 61, { file: longPath(61, 1500) }), ...ignoredRows(40, 101, { file: longPath(101, 1500) })], { footer })
      check(out)
      expect(out.cap.shown + out.cap.parked.length + out.cap.untracked).toBe(60)
      expect(parseCompactBody(out.body).ledger.ids).toBe(140)
    }
  })

  it('retired rows keep their numbers below i so a re-report gets a new id', () => {
    const out = run(heavy(30, 2500))
    const p = check(out)
    expect(p.ledger.ids).toBe(30)
    expect(out.trim.retired.length).toBeGreaterThan(0)
    expect(p.findings.map(f => f.id)).not.toContain(out.trim.retired[0])
  })
})

describe('state budget', () => {
  const hex = (k: number): string => k.toString(16).padStart(12, '0')

  it('closed rows leave first, oldest first, when the state line is over 800 characters', () => {
    const fixed = Array.from({ length: 250 }, (_, i) => row(i + 1, 'MEDIUM', { status: 'fixed', closed: 2, evidence: 'x', base: hex(1), opened: undefined }))
    const out = composeCompact(base({ findings: fixed, ledger: ids(250) }))
    expect(out.trim.steps).toEqual([STEP.stateRetire])
    expect(out.trim.retired[0]).toBe('F1')
    expect(lastLine(out.body).length).toBeLessThanOrEqual(800)
    expect(check(out).ledger.ids).toBe(250)
    expect(out.collapsed).toBe(out.trim.retired.length)
  })

  it('then open rows move from x to u, which drops their base', () => {
    const open = Array.from({ length: 60 }, (_, i) => row(i + 1, 'MEDIUM', { base: hex(i + 1), opened: undefined }))
    const out = composeCompact(base({ findings: open, ledger: ids(60) }))
    expect(out.trim.steps).toEqual([STEP.stateToU])
    expect(lastLine(out.body).length).toBeLessThanOrEqual(800)
    expect(lastLine(out.body)).toContain(' u=F1.F2')
    expect(check(out).findings.filter(f => f.baseUnknown)).toHaveLength(60)
  })

  it('opening commits go before any row: closed rows lose theirs first, then every row', () => {
    const closed = Array.from({ length: 50 }, (_, i) => row(i + 1, 'MEDIUM', { status: 'fixed', closed: 2, evidence: 'x', opened: hex(i + 1) }))
    const open = Array.from({ length: 5 }, (_, i) => row(51 + i, 'MEDIUM', { opened: hex(100 + i) }))
    const some = composeCompact(base({ findings: [...closed, ...open], ledger: ids(55) }))
    expect(some.trim.steps).toEqual([STEP.stateOpened])
    expect(some.trim.retired).toEqual([])
    const p = check(some)
    expect(p.findings.filter(f => f.opened).map(f => f.id)).toEqual(['F51', 'F52', 'F53', 'F54', 'F55'])
    expect(p.findings.filter(f => f.status === 'fixed')).toHaveLength(50)
    const all = composeCompact(base({ findings: Array.from({ length: 60 }, (_, i) => row(i + 1, 'MEDIUM', { opened: hex(i + 1) })), ledger: ids(60) }))
    expect(all.trim.steps).toEqual([STEP.stateOpened])
    expect(lastLine(all.body).length).toBeLessThanOrEqual(800)
    expect(check(all).findings.some(f => f.opened)).toBe(false)
  })

  it('many parked rows keep the state a soft target: the ids go into u, the body still fits and parses', () => {
    const open = Array.from({ length: 200 }, (_, i) => row(i + 1, 'LOW', { base: hex(i + 1), opened: undefined, file: `src/p${i + 1}.ts` }))
    for (const footer of [undefined, ADO]) {
      const out = composeCompact(base({ findings: open, ledger: ids(200), ...(footer ? { footer } : {}) }))
      expect(out.cap.shown).toBe(20)
      expect(out.trim.steps).toContain(STEP.stateToU)
      expect(lastLine(out.body).length).toBeGreaterThan(800)
      const p = check(out)
      expect(p.parked.length + p.hidden).toBeGreaterThan(0)
      expect(p.findings.filter(f => f.baseUnknown).length).toBeGreaterThan(0)
    }
  })

  it('a state within the budget is left alone', () => {
    const out = run(heavy(20, 10, 'LOW'))
    expect(out.trim.steps).toEqual([])
  })
})
