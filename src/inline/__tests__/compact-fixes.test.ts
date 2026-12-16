import { describe, it, expect, vi, beforeEach } from 'vitest'

const completeStructured = vi.fn()
vi.mock('../../llm/provider.js', () => ({ createProvider: vi.fn(() => ({ complete: vi.fn(), completeStructured })) }))

import { createHash } from 'crypto'
import { STEP, composeCompact, type CompactInput } from '../compact-compose.js'
import { parseCompactBody, validateV2, type Finding } from '../compact-rows.js'
import { verifyAny } from '../state.js'
import { COMMENT_BUDGET, SUGGESTED_FIX_MARKER, pmBlocks, splitSuggestedFixes, stripSuggestedFixes } from '../../review/suggested-fix.js'
import { JUDGE_COMPACT_TEXT, JUDGE_OUTPUT_SCHEMA, runJudge } from '../../review/client.js'
import type { ReviewObject } from '../../review/formatter.js'

const A = 'a1b2c3d4e5f6'
const ADO = { history: 'details', state: 'hidden' } as const

const base = (over: Partial<CompactInput>): CompactInput => ({
  findings: [], ledger: { ids: 0, seen: 0, dropped: 0 }, history: [], historyText: '1 new', head12: A, baseDefault: A, state: { n: 1, commits: [A] }, agentId: 'acc-1', fixes: true, ...over,
})
const code = (n: number): string => Array.from({ length: 5 }, (_, i) => `line${i} ${'c'.repeat(Math.floor(n / 5) - 8)}`).join('\n')
const row = (k: number, severity: Finding['severity'], over: Partial<Finding> = {}): Finding => ({
  id: `F${k}`, k, severity, found: 1, status: 'open', title: `Problem number ${k}`, file: `src/m${k}/file.ts`, lines: '10', base: A, opened: A, body: `Explanation of problem ${k}.`, fix: { code: `return fix${k}()` }, ...over,
})
const run = (findings: Finding[], over: Partial<CompactInput> = {}) => composeCompact(base({ findings, ledger: { ids: Math.max(...findings.map(f => f.k)), seen: 0, dropped: 0 }, ...over }))
const heavy = (n: number, pathLen: number, severity: Finding['severity'], from: number, withFix = true): Finding[] =>
  Array.from({ length: n }, (_, i) => row(from + i, severity, { file: `src/${'d'.repeat(pathLen)}/m${from + i}.ts`, body: 'b'.repeat(480), ...(withFix ? { fix: { code: code(480) } } : { fix: undefined }) }))
const blocksOf = (body: string): string[] => [...body.matchAll(/^#### (F\d+)/gm)].map(m => m[1])
const fixIds = (body: string): string[] => {
  const ids: string[] = []
  let current = ''
  for (const line of body.split('\n')) {
    const h = /^#### (F\d+)/.exec(line)
    if (h) current = h[1]
    if (line === `\`\`\`${SUGGESTED_FIX_MARKER}`) ids.push(current)
  }
  return ids
}
const check = (c: ReturnType<typeof composeCompact>) => {
  expect(c.body.length).toBeLessThanOrEqual(COMMENT_BUDGET)
  expect(verifyAny(c.body, 'acc-1')?.version).toBe(2)
  const p = parseCompactBody(c.body)
  expect(validateV2(p)).toBeNull()
  return p
}

describe('rendering', () => {
  it('draws the block under an open block, in the classic form, with the fix-free text above it', () => {
    const out = run([row(1, 'HIGH', { body: 'Full text with the fix sentence.', fix: { code: 'return a()', free: 'Fix-free text.' } })])
    expect(out.body).toContain('#### F1 · HIGH – Problem number 1\n`src/m1/file.ts:10` · found in review 1 · a1b2c3d\n\n  Fix-free text.\n\n**Suggested fix:**\n\n```suggested-fix-v1\nreturn a()\n```\n\n*AI-generated')
    expect(out.body).not.toContain('Full text with the fix sentence.')
    expect(out.fixes).toEqual({ rendered: 1, fresh: 1, carried: 0, trimmed: 0 })
    check(out)
  })

  it('draws no block when the flag is off, and the body is byte-identical to the rows without fixes', () => {
    const withFix = run([row(1, 'HIGH'), row(2, 'LOW')], { fixes: false })
    const without = run([row(1, 'HIGH', { fix: undefined }), row(2, 'LOW', { fix: undefined })], { fixes: false })
    expect(withFix.body).toBe(without.body)
    expect(withFix.fixes).toBeUndefined()
    expect(withFix.body).not.toContain(SUGGESTED_FIX_MARKER)
  })

  it('uses the full text when its block is not drawn', () => {
    const out = run([row(1, 'HIGH', { body: 'Full text.', fix: { code: 'return a()', free: 'Free.' } })], { fixes: false })
    expect(out.body).toContain('  Full text.')
    expect(out.body).not.toContain('Free.')
  })

  it('never draws a block under a fixed, removed or ignored row', () => {
    const out = run([
      row(1, 'HIGH'),
      row(2, 'MEDIUM', { status: 'fixed', closed: 2, evidence: 'if (ok) return' }),
      row(3, 'MEDIUM', { status: 'removed', closed: 2 }),
      row(4, 'LOW', { status: 'ignored', closed: 2, by: 'Jane', reason: 'By design.' }),
    ])
    expect(fixIds(out.body)).toEqual(['F1'])
    expect(out.body).not.toContain('return fix2()')
    expect(out.body).not.toContain('return fix4()')
  })

  it('never draws a block under a parked row', () => {
    const rows = [...heavy(20, 10, 'HIGH', 1), row(21, 'LOW', { title: 'Parked one' })]
    const out = run(rows)
    expect(out.cap.parked).toEqual(['F21'])
    expect(fixIds(out.body)).toHaveLength(20)
    expect(out.body).not.toContain('return fix21()')
    expect(out.fixes).toMatchObject({ rendered: 20, trimmed: 0 })
    check(out)
  })

  it('counts fresh and carried fixes apart', () => {
    const out = run([row(1, 'HIGH'), row(2, 'HIGH', { fix: { code: 'return b()', carried: true } })])
    expect(out.fixes).toEqual({ rendered: 2, fresh: 1, carried: 1, trimmed: 0 })
  })

  it('caps the richer explanation at 800 characters, fix-free text included', () => {
    const out = run([row(1, 'HIGH', { body: 'a'.repeat(1200), fix: { code: 'return a()', free: 'f'.repeat(1000) } }), row(2, 'HIGH', { body: 'g'.repeat(1200), fix: undefined })])
    const text = (id: string): string => out.body.split('\n').find((l, i, all) => all[i - 3]?.startsWith(`#### ${id}`))!.slice(2)
    expect(text('F1')).toBe('f'.repeat(799) + '…')
    expect(text('F2')).toBe('g'.repeat(799) + '…')
    check(out)
  })

  it('a code line with trailing spaces survives as the posted, canonical text', () => {
    const out = run([row(1, 'HIGH', { fix: { code: 'if (a) {   \n  b()\n}' } })])
    expect(out.fixes).toMatchObject({ rendered: 1 })
    expect(out.fixes!.skipped).toBeUndefined()
    expect(parseCompactBody(out.body).findings[0].fix?.code).toBe('if (a) {\n  b()\n}')
  })

  it('falls back to the normal texts and no blocks when a block cannot stand alone', () => {
    const out = run([row(1, 'HIGH', { body: 'Full text.', fix: { code: 'a\rb', free: 'Free.' } }), row(2, 'LOW', { fix: undefined })])
    expect(out.body).not.toContain(SUGGESTED_FIX_MARKER)
    expect(out.body).toContain('  Full text.')
    expect(out.fixes).toEqual({ rendered: 0, fresh: 0, carried: 0, trimmed: 1, skipped: 'unbalanced' })
    check(out)
  })

  it('falls back when the fence would be longer than the limit', () => {
    const out = run([row(1, 'HIGH', { fix: { code: `x ${'`'.repeat(40)} y` } })])
    expect(out.fixes).toMatchObject({ rendered: 0, skipped: 'fence' })
    expect(out.body).not.toContain(SUGGESTED_FIX_MARKER)
  })

  it('uses a fence longer than any backtick run in the code', () => {
    const out = run([row(1, 'HIGH', { fix: { code: 'const s = `a`; const t = ``b``' } })])
    expect(out.body).toContain('\n```suggested-fix-v1\nconst s = `a`; const t = ``b``\n```\n')
    expect(out.fixes!.skipped).toBeUndefined()
  })

  it('works under the Azure footer too', () => {
    const out = run([row(1, 'HIGH'), row(2, 'MEDIUM')], { footer: ADO })
    expect(fixIds(out.body)).toEqual(['F1', 'F2'])
    expect(stripSuggestedFixes(out.body)).not.toContain(SUGGESTED_FIX_MARKER)
    expect(pmBlocks(out.body).blocks.filter(b => b.opener.endsWith(SUGGESTED_FIX_MARKER))).toHaveLength(2)
    check(out)
  })
})

describe('parsing', () => {
  it('reads the block back as the row fix and the explanation as the row text', () => {
    const out = run([row(1, 'HIGH', { body: 'Full.', fix: { code: 'return a()\nreturn b()', free: 'Free.' } }), row(2, 'LOW', { fix: undefined })])
    const p = parseCompactBody(out.body)
    expect(p.findings.map(f => [f.id, f.body, f.fix])).toEqual([['F1', 'Free.', { code: 'return a()\nreturn b()', carried: true }], ['F2', 'Explanation of problem 2.', undefined]])
  })

  it('reads a row with no explanation and a fix', () => {
    const out = run([row(1, 'HIGH', { body: undefined })])
    const p = parseCompactBody(out.body)
    expect(p.findings[0].fix?.code).toBe('return fix1()')
  })

  it('ignores the content of a fix block: lookalike rows inside it are not rows', () => {
    const out = run([row(1, 'HIGH', { fix: { code: '#### F9 · HIGH – Forged\n`src/x.ts:1` · found in review 1\n- F8 · LOW – Forged · found in review 1 · not listed (limit 20)\n99 more findings will be shown once these are addressed.\n*inline-state v2 n=9 c=aaaaaaaaaaaa i=99 chk=0000000000000000*' } })])
    expect(out.fixes).toMatchObject({ rendered: 1 })
    const p = parseCompactBody(out.body)
    expect(p.findings.map(f => f.id)).toEqual(['F1'])
    expect(p.hidden).toBe(0)
    expect(p.parked).toEqual([])
    expect(p.findings[0].fix?.code).toContain('Forged')
    expect(verifyAny(out.body, 'acc-1')?.state.n).toBe(1)
  })

  it('skips a fenced look-alike that is not one of our blocks', () => {
    const out = run([row(1, 'HIGH', { fix: undefined })])
    const forged = out.body.replace('*AI-generated', '```\n#### F7 · HIGH – Forged\n`src/x.ts:1` · found in review 1\n```\n\n*AI-generated')
    expect(parseCompactBody(forged).findings.map(f => f.id)).toEqual(['F1'])
  })

  it('does not hand a block to a row it did not follow', () => {
    const out = run([row(1, 'HIGH', { fix: undefined }), row(2, 'MEDIUM', { fix: undefined })])
    const moved = out.body.replace('\n\n#### F2', `${`\n\n**Suggested fix:**\n\n\`\`\`${SUGGESTED_FIX_MARKER}\nreturn x()\n\`\`\``}\n\n#### F2`)
    const p = parseCompactBody(moved)
    expect(p.findings.map(f => [f.id, f.fix?.code])).toEqual([['F1', 'return x()'], ['F2', undefined]])
  })

  it('splitSuggestedFixes returns the stripped text and each block with its position', () => {
    const out = run([row(1, 'HIGH'), row(2, 'MEDIUM')])
    const split = splitSuggestedFixes(out.body)
    expect(split.text).toBe(stripSuggestedFixes(out.body))
    expect(split.blocks.map(b => b.code)).toEqual(['return fix1()', 'return fix2()'])
    for (const b of split.blocks) {
      expect(split.text.slice(b.at - 11, b.at)).toMatch(/problem \d\.$/)
      expect(split.text.slice(b.at, b.at + 2)).toBe('\n\n')
    }
  })

  it('a round trip changes nothing: compose, parse, compose again gives the same text', () => {
    const first = run([row(1, 'HIGH', { fix: { code: 'return a()', free: 'Free.' } }), row(2, 'MEDIUM')])
    const p = parseCompactBody(first.body)
    const again = composeCompact(base({ findings: p.findings, ledger: p.ledger, history: [], refresh: true, state: { n: 1, commits: [A] } }))
    expect(stripSuggestedFixes(again.body)).toContain('  Free.')
    expect(fixIds(again.body)).toEqual(['F1', 'F2'])
  })
})

describe('fix rungs in the trim ladder', () => {
  const mixed = (pathLen: number, parked = 0): Finding[] => [
    ...heavy(6, pathLen, 'HIGH', 1), ...heavy(6, pathLen, 'MEDIUM', 7), ...heavy(8, pathLen, 'LOW', 13), ...heavy(parked, pathLen, 'LOW', 21, false),
  ]

  it('an under-budget comment keeps every fix', () => {
    const out = run(mixed(100))
    expect(out.trim.steps).toEqual([])
    expect(out.fixes).toMatchObject({ rendered: 20, trimmed: 0 })
  })

  it('step 5: LOW fixes go first, bottom block first', () => {
    const out = run(mixed(500))
    expect(out.trim.steps).toEqual([STEP.fixLow])
    const ids = fixIds(out.body)
    expect(ids.length).toBeLessThan(20)
    expect(ids.slice(0, 12)).toEqual(Array.from({ length: 12 }, (_, i) => `F${i + 1}`))
    const lowKept = ids.filter(id => Number(id.slice(1)) >= 13)
    expect(lowKept).toEqual(Array.from({ length: lowKept.length }, (_, i) => `F${13 + i}`))
    expect(out.fixes!.trimmed).toBe(20 - ids.length)
    check(out)
  })

  it('step 6: MEDIUM fixes follow once every LOW fix is gone, HIGH ones stay', () => {
    const out = run(mixed(800))
    expect(out.trim.steps.slice(0, 2)).toEqual([STEP.fixLow, STEP.fixMedium])
    expect(out.trim.steps).not.toContain(STEP.fixHigh)
    const ids = fixIds(out.body)
    expect(ids.filter(id => Number(id.slice(1)) >= 13)).toEqual([])
    expect(ids.slice(0, 6)).toEqual(['F1', 'F2', 'F3', 'F4', 'F5', 'F6'])
    check(out)
  })

  it('step 11: HIGH fixes are the last to go, bottom first, after the explanations and parked notes', () => {
    const out = run(mixed(800, 8))
    const steps = out.trim.steps
    expect(steps.slice(0, 4)).toEqual([STEP.fixLow, STEP.fixMedium, STEP.shortLow, STEP.shortMedium])
    expect(steps).toContain(STEP.fixHigh)
    expect(steps.indexOf(STEP.fixHigh)).toBeGreaterThan(steps.indexOf(STEP.notesParked))
    const ids = fixIds(out.body)
    expect(ids).toEqual(ids.slice(0).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1))))
    expect(ids.every(id => Number(id.slice(1)) <= 6)).toBe(true)
    check(out)
  })

  it('terminal overflow drops every fix with the parked blocks and still fits', () => {
    const out = run(mixed(1000, 20))
    expect(out.trim.steps).toEqual(expect.arrayContaining([STEP.fixLow, STEP.fixMedium, STEP.fixHigh, STEP.parkMore]))
    expect(out.body).not.toContain(SUGGESTED_FIX_MARKER)
    check(out)
  })

  it('a trimmed fix cannot come back: the next read has no block for it', () => {
    const first = run(mixed(500))
    const p = parseCompactBody(first.body)
    const kept = p.findings.filter(f => f.fix).length
    expect(kept).toBe(first.fixes!.rendered)
    expect(p.findings.filter(f => !f.fix).length).toBe(20 - kept)
  })

  it('20 findings at the largest size with fixes keep the guarantee on both footers', () => {
    for (const footer of [undefined, ADO]) {
      const out = run([...heavy(20, 100, 'HIGH', 1), ...heavy(10, 200, 'LOW', 21, false)], { ...(footer ? { footer } : {}), history: Array.from({ length: 5 }, (_, i) => `- Review ${i + 1} · a1b2c3d · ${'x'.repeat(150)}`), state: { n: 6, commits: [A] } })
      check(out)
      expect(out.fixes!.rendered + out.fixes!.trimmed).toBe(20)
    }
  })
})

describe('the compact judge add-on', () => {
  const review: ReviewObject = { summary: 's', findings: [{ severity: 'HIGH', title: 't', file: 'a.ts', lines: '1', body: 'b' }], behavioral_diff: [], production_risk: [], unresolved_questions: [], delta_stats: { resolved: 0, still_open: 0, new_findings: 1 } }
  const hash = (system: string, user: unknown, schema: unknown): string => createHash('sha256').update(JSON.stringify([system, user, schema])).digest('hex')
  const judgeObject = { decisions: [{ candidate_id: 'c0', reason_category: 'validated', evidence: 'a.ts:1', note: 'ok', score: 8 }], summary: 'A judged summary that is long enough.', behavioral_diff: [], production_risk: [], unresolved_questions: [], merge_confidence: 70 }
  const usage = { input_tokens: 1, output_tokens: 1 }
  beforeEach(() => { completeStructured.mockReset(); completeStructured.mockResolvedValue({ object: judgeObject, usage }) })

  const requestOf = async (...tail: unknown[]): Promise<{ system: string; user: unknown; schema: any }> => {
    completeStructured.mockClear()
    await (runJudge as (...a: unknown[]) => Promise<unknown>)('k', 'm', 1, 1000, '', 'DIFF', review, [], undefined, false, undefined, ...tail)
    const [system, user, schema] = completeStructured.mock.calls[0]
    return { system, user, schema }
  }
  const frozen = structuredClone(JUDGE_OUTPUT_SCHEMA)

  it('is added only with compactText, and replaces the length rule in the schema', async () => {
    const plain = await requestOf()
    const compact = await requestOf({ compactText: true })
    expect(plain.system).not.toContain('COMPACT FINDING TEXT')
    expect(compact.system.endsWith(`${JUDGE_COMPACT_TEXT}\n`)).toBe(true)
    expect(compact.system.startsWith(plain.system.trimEnd())).toBe(true)
    expect(compact.user).toEqual(plain.user)
    expect(plain.schema).toBe(JUDGE_OUTPUT_SCHEMA)
    expect(compact.schema).not.toBe(JUDGE_OUTPUT_SCHEMA)
    expect(compact.schema.properties.decisions.items.properties.rewritten_body.description).toContain('2-4 sentences, 250-500 characters')
    expect(JUDGE_OUTPUT_SCHEMA).toEqual(frozen)
  })

  it('also rewrites the fix-free description when proposals are on, and keeps the proposal fields', async () => {
    const compact = await requestOf({ proposals: true, codeProposals: true, compactText: true })
    const props = compact.schema.properties.decisions.items.properties
    expect(props.body_without_fix.description).toContain('2-4 sentences')
    expect(props.proposal).toBeDefined()
    const classic = await requestOf({ proposals: true, codeProposals: true })
    expect(classic.schema.properties.decisions.items.properties.body_without_fix.description).toContain('1–3 sentences')
  })

  it('combines with the open-findings and fixed-claims texts in a fixed order', async () => {
    const open = { block: '## Still Open on This PR\n- F1' }
    const confirm = { block: '## Fixed Claims to Confirm', ids: ['F1'] }
    const r = await requestOf({ compactText: true }, open, 'undecided', confirm)
    const i = (s: string): number => r.system.indexOf(s)
    expect(i('## OPEN FINDINGS ON THIS PR')).toBeGreaterThan(0)
    expect(i('## FIXED CLAIMS')).toBeGreaterThan(i('## OPEN FINDINGS ON THIS PR'))
    expect(i('## COMPACT FINDING TEXT')).toBeGreaterThan(i('## FIXED CLAIMS'))
    expect(r.schema.properties.fixed_confirmations).toBeDefined()
  })

  it('classic, threads and benchmark requests keep their hash: no options, empty options and every other option set are untouched by the add-on', async () => {
    const sets: unknown[][] = [[], [undefined], [{}], [{ quality: true }], [{ proposals: true, codeProposals: true }], [{ quality: true, proposals: true, codeProposals: true }], [undefined, { block: 'open' }, true]]
    const before = new Map<number, string>()
    for (const [n, tail] of sets.entries()) { const r = await requestOf(...tail); before.set(n, hash(r.system, r.user, r.schema)) }
    expect(new Set([before.get(0), before.get(1), before.get(2)]).size).toBe(1)
    for (const [n, tail] of sets.entries()) {
      const r = await requestOf(...tail)
      expect(hash(r.system, r.user, r.schema)).toBe(before.get(n))
      expect(r.system).not.toContain('COMPACT FINDING TEXT')
    }
    const withText = await requestOf({ compactText: true })
    expect(hash(withText.system, withText.user, withText.schema)).not.toBe(before.get(0))
  })
})
