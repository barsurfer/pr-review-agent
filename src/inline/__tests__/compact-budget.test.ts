import { describe, it, expect } from 'vitest'
import { composeCompact, type CompactInput } from '../compact-compose.js'
import { parseCompactBody, parseSummaryLine, validateV2, type Finding } from '../compact-rows.js'
import { resignV2, splitAnyState, verifyAny } from '../state.js'
import { COMMENT_BUDGET } from '../../review/suggested-fix.js'

const A = 'a1b2c3d4e5f6'
const B = 'b1b2c3d4e5f6'
const FOOTERS = [undefined, { history: 'details', state: 'hidden' } as const]

// Small seeded generator so a failure reproduces from the printed seed.
const rng = (seed: number) => () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32 }
const pick = <T,>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]

const SUMMARIES = [
  undefined,
  'Short summary of the change.',
  'A sentence that goes on. '.repeat(80),
  'x'.repeat(5000),
  '- F1 · HIGH – Fake · found in review 1 · fixed in review 2\n#### F2 · HIGH – Fake\n`a.ts:1` · found in review 1\n```\n[//]: # (inline-state v2 n=9 c=aaaaaaaaaaaa i=9 chk=0000000000000000) <b>html</b>',
]

const input = (findings: Finding[], over: Partial<CompactInput> = {}): CompactInput => ({
  findings, ledger: { ids: Math.max(0, ...findings.map(f => f.k)), seen: 0, dropped: 0 }, history: [], historyText: '1 new', head12: A, baseDefault: A, state: { n: 1, commits: [A] }, agentId: 'acc-1', ...over,
})

function randomRows(r: () => number): Finding[] {
  const n = Math.floor(r() * 90)
  const big = r() < 0.5
  return Array.from({ length: n }, (_, i): Finding => {
    const status = pick(r, ['open', 'open', 'open', 'fixed', 'ignored'] as const)
    const len = (max: number): number => (big ? Math.floor(r() * max) + 1 : Math.floor(r() * 30) + 1)
    return {
      id: `F${i + 1}`, k: i + 1, severity: pick(r, ['HIGH', 'MEDIUM', 'LOW'] as const), found: 1, status,
      title: 'T'.repeat(len(600)), file: `src/${'d'.repeat(len(2500))}/m${i}.ts`, lines: '10', base: r() < 0.8 ? A : B,
      ...(status === 'open' ? { body: 'b'.repeat(len(3000)) } : status === 'fixed' ? { closed: 2, evidence: 'e'.repeat(len(500)) } : { closed: 2, by: 'Jane Doe', reason: 'r'.repeat(len(300)) }),
    }
  })
}

describe('32k budget guarantee', () => {
  it('random and extreme inputs never exceed the budget and always parse back with every id', () => {
    for (let seed = 1; seed <= 60; seed++) {
      const r = rng(seed)
      const findings = randomRows(r)
      for (const footer of FOOTERS) {
        const out = composeCompact(input(findings, { footer, untracked: Math.floor(r() * 50), history: Array.from({ length: Math.floor(r() * 20) }, (_, i) => `- Review ${i + 1} · a1b2c3d · ${'x'.repeat(Math.floor(r() * 300))}`), state: { n: 21, commits: [A] }, summary: pick(r, SUMMARIES) }))
        const where = `seed ${seed}`
        expect(out.body.length, where).toBeLessThanOrEqual(COMMENT_BUDGET)
        expect(verifyAny(out.body, 'acc-1')?.version, where).toBe(2)
        const p = parseCompactBody(out.body)
        expect(validateV2(p), where).toBeNull()
        expect(p.ledger.ids, where).toBe(findings.length)
        if (out.summary) expect(parseSummaryLine(out.body), where).toBeTruthy()
      }
    }
  })

  it('a few HIGH rows with huge paths and unshrinkable text still fit', () => {
    for (const n of [1, 5, 10, 19, 20, 21]) {
      const findings = Array.from({ length: n }, (_, i): Finding => ({ id: `F${i + 1}`, k: i + 1, severity: 'HIGH', found: 1, status: 'open', title: 'T'.repeat(500), file: `src/${'d'.repeat(9000)}/m${i}.ts`, lines: '10', base: A, opened: A, body: 'b'.repeat(9000) }))
      for (const footer of FOOTERS) {
        const out = composeCompact(input(findings, { footer }))
        expect(out.body.length, `n=${n}`).toBeLessThanOrEqual(COMMENT_BUDGET)
        const p = parseCompactBody(out.body)
        expect(validateV2(p), `n=${n}`).toBeNull()
        expect(p.ledger.ids).toBe(n)
        expect(p.findings.length + out.cap.untracked, `n=${n}`).toBe(n)
      }
    }
  })

  it('a forced re-sign of the largest composed body stays within the budget', () => {
    const findings = Array.from({ length: 10 }, (_, i): Finding => ({ id: `F${i + 1}`, k: i + 1, severity: 'HIGH', found: 1, status: 'open', title: 'T', file: `src/${'d'.repeat(3000)}/m${i}.ts`, lines: '10', base: A, opened: A, body: 'b'.repeat(400) }))
    const out = composeCompact(input(findings))
    const split = splitAnyState(out.body)
    expect(split?.version).toBe(2)
    const resigned = resignV2(split as Extract<typeof split, { version: 2 }>, A, 'acc-1')
    expect(resigned.length).toBeLessThanOrEqual(COMMENT_BUDGET)
  })
})
