import { describe, it, expect } from 'vitest'
import { allocateIds, describeIds } from '../finding-ids.js'
import { renderReview, type PostedOpts, type ReviewFinding, type ReviewObject } from '../formatter.js'
import { MARKDOWN, AZURE_MARKUP } from '../../render/markup.js'

const f = (title: string, file = 'src/a.ts', lines = '10', severity: ReviewFinding['severity'] = 'HIGH'): ReviewFinding => ({ severity, title, file, lines, body: `${title} body.` })
const obj = (findings: ReviewFinding[]): ReviewObject => ({ summary: 's', findings, behavioral_diff: [], production_risk: [], unresolved_questions: [] })
const identity = (n: number): number[] => Array.from({ length: n }, (_, i) => i)

// A review as the app posts it: ids allocated against what came before, then rendered as blocks.
function post(findings: ReviewFinding[], previous: string[], markup = MARKDOWN): { body: string; ids: string[] } {
  const plan = allocateIds(findings, identity(findings.length), previous.map(body => ({ body })))!
  const posted: PostedOpts = { ids: plan.ids, markup }
  return { body: renderReview(obj(findings), { posted }), ids: plan.ids }
}
const legacy = (findings: ReviewFinding[]): string => renderReview(obj(findings))

describe('allocateIds', () => {
  it('starts at F1 with nothing before', () => {
    expect(allocateIds([f('a'), f('b')], [0, 1], [])!.ids).toEqual(['F1', 'F2'])
  })
  it('follows the posted order and keys by the original index', () => {
    const plan = allocateIds([f('low', 'a.ts', '1', 'LOW'), f('high', 'b.ts', '2')], [1, 0], [])!
    expect(plan.ids).toEqual(['F2', 'F1'])
  })
  it('old list reviews add nothing, so legacy -> new -> new numbers from the first block review', () => {
    const first = post([f('a')], [legacy([f('a'), f('z')])])
    expect(first.ids).toEqual(['F1'])
    const second = post([f('a'), f('b')], [legacy([f('a'), f('z')]), first.body])
    expect(second.ids).toEqual(['F1', 'F2'])
    const third = post([f('b'), f('c')], [legacy([f('a')]), first.body, second.body])
    expect(third.ids).toEqual(['F2', 'F3'])
  })
  it('gives two reviews in a row with the same 170-character title the same id', () => {
    const long = 'Buffer · · ' + 'a'.repeat(170)
    const one = post([f(long)], [])
    const two = post([f(long)], [one.body])
    const three = post([f(long)], [one.body, two.body])
    expect([one.ids, two.ids, three.ids]).toEqual([['F1'], ['F1'], ['F1']])
  })
  it('matches on path and normalised title, not on lines, severity or punctuation', () => {
    const one = post([f('Pool leaks!', 'src/a.ts', '10')], [])
    expect(allocateIds([f('pool  leaks', 'src/a.ts', '99', 'LOW')], [0], [{ body: one.body }])!.ids).toEqual(['F1'])
    expect(allocateIds([f('Pool leaks', 'src/b.ts')], [0], [{ body: one.body }])!.ids).toEqual(['F2'])
    expect(allocateIds([f('Pool leaks more')], [0], [{ body: one.body }])!.ids).toEqual(['F2'])
  })
  it('lets the newest review decide what an id means, and each id is taken once', () => {
    const a = post([f('same'), f('other', 'src/b.ts')], [])
    const b = post([f('same'), f('same'), f('x', 'src/c.ts')], [a.body])
    expect(b.ids).toEqual(['F1', 'F3', 'F4'])
    const c = post([f('same'), f('same')], [a.body, b.body])
    expect(c.ids).toEqual(['F1', 'F3'])
  })
  it('takes the lowest id when F1 sits in two prior reviews with two same-key findings', () => {
    const block = (id: string): string => `#### ${id} · HIGH – dup\n\`src/a.ts:10\`\n\n  dup body.`
    const review = (...ids: string[]): string => `### Summary\ns\n\n### Findings\n${ids.map(block).join('\n\n')}\n\n### Behavioral Diff\nNone.`
    const plan = allocateIds([f('dup'), f('dup'), f('dup')], [0, 1, 2], [{ body: review('F1') }, { body: review('F1', 'F2') }])!
    expect(plan.ids).toEqual(['F1', 'F2', 'F3'])
    expect(plan.reused).toEqual(['F1', 'F2'])
  })
  it('reads src/a.ts:10 with empty or unknown lines as the same path', () => {
    const a = post([f('t', 'src/a.ts', '10')], [])
    expect(allocateIds([f('t', 'src/a.ts:10', '')], [0], [{ body: a.body }])!.ids).toEqual(['F1'])
    expect(allocateIds([f('t', 'src/a.ts:10', 'unknown')], [0], [{ body: a.body }])!.ids).toEqual(['F1'])
    expect(allocateIds([f('t', 'src/a.ts:10\u200b', '')], [0], [{ body: a.body }])!.ids).toEqual(['F1'])
  })
  it('keeps the same id on Azure, where the stored title carries U+200B', () => {
    const a = post([f('<input> lacks a label')], [], AZURE_MARKUP)
    expect(allocateIds([f('<input> lacks a label')], [0], [{ body: a.body }])!.ids).toEqual(['F1'])
  })
  it('returns null once an id would pass 999999', () => {
    const prior = post([f('last')], []).body.replace('F1', 'F999998')
    expect(allocateIds([f('new')], [0], [{ body: prior }])!.ids).toEqual(['F999999'])
    expect(allocateIds([f('new'), f('newer')], [0, 1], [{ body: prior }])).toBeNull()
  })
  it('restarts at F1 when no earlier review is passed, as --force clean does', () => {
    expect(allocateIds([f('a')], [0], [])!.ids).toEqual(['F1'])
  })
})

describe('describeIds', () => {
  it('lists the new range and the reused ids', () => {
    expect(describeIds({ ids: [], fresh: ['F4', 'F5', 'F6'], reused: ['F2'] })).toBe('Finding ids: F4-F6 (1 reused: F2)')
    expect(describeIds({ ids: [], fresh: ['F1'], reused: [] })).toBe('Finding ids: F1')
    expect(describeIds({ ids: [], fresh: [], reused: ['F3', 'F1'] })).toBe('Finding ids: (2 reused: F1, F3)')
  })
})
