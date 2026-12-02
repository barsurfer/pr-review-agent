import { describe, it, expect } from 'vitest'
import { composeCompact, type CompactInput } from '../compact-compose.js'
import { hiddenLine, historyWithCounts, parseCompactBody, parseCompactHistory, validateV2, type Finding } from '../compact-rows.js'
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
const rows = (n: number, severity: Finding['severity'] = 'LOW', from = 1): Finding[] => Array.from({ length: n }, (_, i) => row(from + i, severity))
const longPath = (k: number, n: number): string => `src/${'d'.repeat(n)}/m${k}.ts`
const blocks = (body: string): string[] => body.match(/^#### F\d+/gm) ?? []
const ids = (n: number): { ids: number; seen: number; dropped: number } => ({ ids: n, seen: 0, dropped: 0 })
const check = (c: ReturnType<typeof composeCompact>) => {
  expect(c.body.length).toBeLessThanOrEqual(COMMENT_BUDGET)
  expect(verifyAny(c.body, 'acc-1')?.version).toBe(2)
  const p = parseCompactBody(c.body)
  expect(validateV2(p)).toBeNull()
  return p
}

describe('cap and parking', () => {
  it('shows 20 open findings and parks the rest with their ids, text and a hidden count', () => {
    const out = composeCompact(base({ findings: rows(25), ledger: ids(25) }))
    expect(blocks(out.body)).toHaveLength(20)
    expect(out.body).toContain('5 more findings are listed below and will be shown once these are addressed.')
    expect(out.body).toContain('**Not listed (limit 20)**')
    expect(out.body).toContain('- F21 · LOW – Problem number 21 in the module · `src/m21/file.ts:10` · found in review 1 · not listed (limit 20)')
    expect(out.body).toContain('- Review 1 · a1b2c3d · 1 new · 5 parked')
    expect(out.cap).toEqual({ limit: 20, shown: 20, parked: ['F21', 'F22', 'F23', 'F24', 'F25'], untracked: 0 })
    const p = check(out)
    expect(p.parked).toEqual(['F21', 'F22', 'F23', 'F24', 'F25'])
    expect(p.hidden).toBe(5)
    expect(p.findings.find(f => f.id === 'F23')).toMatchObject({ status: 'open', severity: 'LOW', body: 'Explanation of problem 23.' })
  })

  it('singular hidden line and the untracked remainder come back from the printed count', () => {
    const out = composeCompact(base({ findings: rows(21), untracked: 2, ledger: ids(21) }))
    expect(out.body).toContain('3 more findings (1 listed below; 2 will be re-reported once these are addressed).')
    const p = parseCompactBody(out.body)
    expect(p.hidden - p.parked.length).toBe(2)
    expect(composeCompact(base({ findings: rows(20), untracked: 1 })).body).toContain('1 more finding will be re-reported once these are addressed.')
  })

  it('a new HIGH displaces the lowest, newest open row: it keeps its id and state and stays open', () => {
    const open = [...rows(19, 'MEDIUM'), row(20, 'LOW'), row(21, 'HIGH')]
    const out = composeCompact(base({ findings: open, ledger: ids(21) }))
    expect(blocks(out.body)[0]).toBe('#### F21')
    expect(blocks(out.body)).not.toContain('#### F20')
    expect(out.cap.parked).toEqual(['F20'])
    expect(out.body).toContain('1 more finding is listed below and will be shown once these are addressed.')
    const p = check(out)
    expect(p.findings.find(f => f.id === 'F20')).toMatchObject({ status: 'open', severity: 'LOW', title: 'Problem number 20 in the module', body: 'Explanation of problem 20.' })
  })

  it('within one severity the older rows stay shown and the newest are parked first', () => {
    const out = composeCompact(base({ findings: [...rows(3, 'MEDIUM', 30), ...rows(19, 'MEDIUM')], ledger: ids(32) }))
    expect(out.cap.parked).toEqual(['F31', 'F32'])
    expect(out.cap.shown).toBe(20)
  })

  it('a parked row is promoted with its recorded text once a slot frees', () => {
    const first = composeCompact(base({ findings: [...rows(19, 'MEDIUM'), row(20, 'LOW'), row(21, 'HIGH')], ledger: ids(21) }))
    const p = parseCompactBody(first.body)
    const fixed = p.findings.map(f => (f.id === 'F5' ? { ...f, status: 'fixed' as const, closed: 2, evidence: 'if (ok) return' } : f))
    const next = composeCompact(base({ findings: fixed, ledger: p.ledger, state: { n: 2, commits: [A] }, historyText: '1 fixed', untracked: p.hidden - p.parked.length }))
    expect(blocks(next.body)).toContain('#### F20')
    expect(next.body).toContain('  Explanation of problem 20.')
    expect(next.cap.parked).toEqual([])
    expect(next.body).not.toContain('more finding')
    expect(next.body).not.toContain('**Not listed')
  })

  it('a reopen that pushes the open set past 20 parks the lowest rows, not the reopened HIGH', () => {
    const reopened = row(40, 'HIGH', { status: 'reopened', closed: 3, by: 'Jane Doe' })
    const out = composeCompact(base({ findings: [...rows(20), reopened], ledger: ids(40) }))
    expect(blocks(out.body)[0]).toBe('#### F40')
    expect(out.cap.parked).toEqual(['F20'])
    expect(check(out).findings.find(f => f.id === 'F40')).toMatchObject({ status: 'reopened', by: 'Jane Doe' })
  })

  it('a parked row that was reopened keeps its status and its was-link through a round trip', () => {
    const reopened = row(30, 'LOW', { status: 'reopened', closed: 2, was: 'F2' })
    const out = composeCompact(base({ findings: [...rows(20, 'MEDIUM'), reopened], ledger: ids(30) }))
    expect(out.body).toContain('found in review 1 · reopened in review 2 · was F2 (ignored) · not listed (limit 20)')
    expect(parseCompactBody(out.body).findings.find(f => f.id === 'F30')).toMatchObject({ status: 'reopened', closed: 2, was: 'F2' })
  })

  it('a migrated summary with more than 20 open rows shows 20 and parks the rest on the first write', () => {
    const migrated = Array.from({ length: 27 }, (_, i) => row(i + 1, i % 3 === 0 ? 'HIGH' : 'MEDIUM'))
    const out = composeCompact(base({ findings: migrated, ledger: ids(27), refresh: true, history: ['- Review 1 · a1b2c3d · 27 open'] }))
    expect(out.cap.shown).toBe(20)
    expect(out.cap.parked).toHaveLength(7)
    expect(out.body).toContain('7 more findings are listed below and will be shown once these are addressed.')
    expect(out.body.match(/- Review /g)).toHaveLength(1)
    expect(check(out).findings).toHaveLength(27)
  })

  it('untracked is kept when nothing is open, with its own wording, and reads back', () => {
    const out = composeCompact(base({ findings: [row(1, 'HIGH', { status: 'fixed', closed: 2 })], untracked: 4 }))
    expect(out.cap.untracked).toBe(4)
    expect(out.body).toContain('4 more findings were found but not tracked; a full re-review lists them.')
    expect(check(out).hidden).toBe(4)
  })

  it('the cap and the parked section are the same on Azure', () => {
    const out = composeCompact(base({ findings: rows(22), footer: ADO, ledger: ids(22) }))
    expect(blocks(out.body)).toHaveLength(20)
    expect(out.body).toMatch(/<details><summary>Review history<\/summary>\n\n- Review 1 .*\n\n\*\*Not listed \(limit 20\)\*\*/)
    expect(check(out).parked).toEqual(['F21', 'F22'])
  })
})

describe('the hidden-count line', () => {
  it('says which findings are listed below and which come back only if a later review finds them', () => {
    expect(hiddenLine(4, 6)).toBe('10 more findings (4 listed below; 6 will be re-reported once these are addressed).')
    expect(hiddenLine(5, 0)).toBe('5 more findings are listed below and will be shown once these are addressed.')
    expect(hiddenLine(1, 0)).toBe('1 more finding is listed below and will be shown once these are addressed.')
    expect(hiddenLine(0, 3)).toBe('3 more findings will be re-reported once these are addressed.')
    expect(hiddenLine(0, 1)).toBe('1 more finding will be re-reported once these are addressed.')
  })

  it('a composed summary with both kinds prints the split and the parser gets the total and the untracked remainder back', () => {
    const out = composeCompact(base({ findings: rows(24), untracked: 6, ledger: ids(24) }))
    expect(out.body).toContain('10 more findings (4 listed below; 6 will be re-reported once these are addressed).')
    const p = parseCompactBody(out.body)
    expect(p.hidden).toBe(10)
    expect(p.parked).toHaveLength(4)
    expect(p.hidden - p.parked.length).toBe(6)
  })

  it('reads every earlier wording and the new ones, with the same total', () => {
    const wordings: Array<[string, number]> = [
      ['10 more findings will be shown once these are addressed.', 10],
      ['1 more finding will be shown once these are addressed.', 1],
      ['5 more findings were found but not tracked; a full re-review lists them.', 5],
      ['1 more finding was found but not tracked; a full re-review lists them.', 1],
      ['10 more findings (4 listed below; 6 will be re-reported once these are addressed).', 10],
      ['5 more findings are listed below and will be shown once these are addressed.', 5],
      ['1 more finding is listed below and will be shown once these are addressed.', 1],
      ['3 more findings will be re-reported once these are addressed.', 3],
      ['1 more finding will be re-reported once these are addressed.', 1],
    ]
    for (const [line, n] of wordings) {
      const body = composeCompact(base({ findings: rows(2), ledger: ids(2) })).body.replace('*AI-generated findings', `${line}\n\n*AI-generated findings`)
      expect(parseCompactBody(body).hidden, line).toBe(n)
    }
  })
})

describe('the history counts', () => {
  it('splits the open count into listed and parked and names untracked findings', () => {
    expect(historyWithCounts('no new findings · 22 open', 20, 2, 20)).toBe('no new findings · 22 open (20 listed, 2 parked) · 20 found but not tracked')
    expect(historyWithCounts('3 new · 20 open', 20, 0, 4)).toBe('3 new · 20 open · 4 found but not tracked')
    expect(historyWithCounts('1 new · 21 open', 20, 1, 0)).toBe('1 new · 21 open (20 listed, 1 parked)')
    expect(historyWithCounts('reviewed · nothing to report', 20, 2, 0)).toBe('reviewed · nothing to report · 2 parked')
    expect(historyWithCounts('2 new · 2 open', 2, 0, 0)).toBe('2 new · 2 open')
  })

  it('the history parser reads the old and the new wording', () => {
    const lines = [
      '- Review 3 · c0f8e3c · no new findings · 22 open · 22 not listed (limit 20)',
      '- Review 4 · c0f8e3c · no new findings · 22 open (20 listed, 2 parked) · 20 found but not tracked',
    ]
    expect(parseCompactHistory(lines.join('\n'))).toEqual(lines)
  })
})
