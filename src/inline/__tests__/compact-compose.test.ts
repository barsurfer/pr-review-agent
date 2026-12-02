import { describe, it, expect } from 'vitest'
import { composeCompact, type CompactInput } from '../compact-compose.js'
import { helpLine, parseCompactBody, type Finding } from '../compact-rows.js'
import { verifyAny } from '../state.js'
import { COMMENT_BUDGET } from '../../review/suggested-fix.js'
import { PARTIAL_FILTER_LINE, isNoticeSummary, CONTENT_FILTER_MARKER } from '../../review/content-filter.js'

const A = 'a1b2c3d4e5f6'
const B = '9f8e7d6c5b4a'
const sig = (s: string): string => s.replace(/chk=[0-9a-f]{16}/, 'chk=<16 hex>')
const ADO = { history: 'details', state: 'hidden' } as const

const F1: Finding = { id: 'F1', k: 1, severity: 'HIGH', found: 1, status: 'open', title: 'Null dereference when the config file is missing', file: 'src/config.ts', lines: '42-44', base: A, opened: A, body: 'loadConfig() returns undefined and line 44 reads cfg.timeout without a check.' }
const F2: Finding = { id: 'F2', k: 2, severity: 'MEDIUM', found: 1, status: 'open', title: 'Retry loop never backs off', file: 'src/jobs/sync.ts', lines: '120-131', base: A, opened: A, body: 'Every 5xx is retried at once.' }
const F3: Finding = { id: 'F3', k: 3, severity: 'LOW', found: 1, status: 'open', title: 'Timeout is a magic number', file: 'src/net/client.ts', lines: '17', base: A, opened: A, body: '30000 is repeated in two places.' }

const base = (over: Partial<CompactInput>): CompactInput => ({
  findings: [], ledger: { ids: 0, seen: 0, dropped: 0 }, history: [], historyText: 'no findings', head12: A, baseDefault: A, state: { n: 1, commits: [A] }, agentId: 'acc-1', ...over,
})

describe('layout', () => {
  const first = (over: Partial<CompactInput> = {}) => composeCompact(base({ findings: [F1, F2, F3], ledger: { ids: 3, seen: 0, dropped: 0 }, historyText: '3 new · 3 open', ...over }))
  const blocks = [
    '#### F1 · HIGH – Null dereference when the config file is missing',
    '`src/config.ts:42-44` · found in review 1 · a1b2c3d',
    '',
    '  loadConfig() returns undefined and line 44 reads cfg.timeout without a check.',
    '',
    '#### F2 · MEDIUM – Retry loop never backs off',
    '`src/jobs/sync.ts:120-131` · found in review 1 · a1b2c3d',
    '',
    '  Every 5xx is retried at once.',
    '',
    '#### F3 · LOW – Timeout is a magic number',
    '`src/net/client.ts:17` · found in review 1 · a1b2c3d',
    '',
    '  30000 is repeated in two places.',
    '',
    '*AI-generated findings; a human reviewer makes the final call.*',
    '',
  ]

  it('first review on Bitbucket: a rule, a visible history and a visible state line, no HTML', () => {
    const out = first()
    expect(sig(out.body)).toBe([
      '### Review findings', '', helpLine('mention'), '', ...blocks,
      '---', '', '**Review history**', '', '- Review 1 · a1b2c3d · 3 new · 3 open', '',
      '*inline-state v2 n=1 c=a1b2c3d4e5f6 o=a1b2c3d4e5f6:F1.F2.F3 i=3 chk=<16 hex>*',
    ].join('\n'))
    expect(out.body).not.toMatch(/<\/?[a-z]/i)
    expect(out.body).not.toContain('[//]:')
    expect(verifyAny(out.body, 'acc-1')).toEqual({ state: { n: 1, commits: [A] }, version: 2 })
  })

  it('first review on Azure: details hold the history and the hidden state line comes last', () => {
    const out = first({ footer: ADO })
    expect(sig(out.body)).toBe([
      '### Review findings', '', helpLine('mention'), '', ...blocks,
      '<details><summary>Review history</summary>', '', '- Review 1 · a1b2c3d · 3 new · 3 open', '', '</details>', '',
      '[//]: # (inline-state v2 n=1 c=a1b2c3d4e5f6 o=a1b2c3d4e5f6:F1.F2.F3 i=3 chk=<16 hex>)',
    ].join('\n'))
    expect(out.body.trimEnd().split('\n').pop()).toMatch(/^\[\/\/\]: # \(inline-state v2 /)
    expect(verifyAny(out.body, 'acc-1')?.version).toBe(2)
  })

  it('a re-review keeps the original text of closed rows in the notes and lists other bases in x', () => {
    const fixed: Finding = { ...F1, status: 'fixed', closed: 2, evidence: 'if (!cfg) return DEFAULTS', base: B }
    const ignored: Finding = { ...F3, status: 'ignored', closed: 1, by: 'Jane Doe', reason: "I'll leave the timeout one.", base: B }
    const f4: Finding = { id: 'F4', k: 4, severity: 'HIGH', found: 2, status: 'open', title: 'SQL built from request input', file: 'src/api/users.ts', lines: '88', base: B, body: 'Pass it as a parameter.' }
    const out = composeCompact(base({
      findings: [fixed, { ...F2, base: A, opened: A }, ignored, f4], ledger: { ids: 4, seen: 5022, dropped: 0 }, head12: B, baseDefault: B,
      state: { n: 2, commits: [A, B] }, history: [`- Review 1 · ${A.slice(0, 7)} · 3 new · 3 open`], historyText: '1 new · 1 fixed · 1 ignored by developers · 2 open',
    }))
    const body = out.body
    expect(body.indexOf('#### F4')).toBeLessThan(body.indexOf('#### F2'))
    expect(body).toContain('**Fixed**\n\n- F1 · HIGH – Null dereference when the config file is missing · `src/config.ts:42-44` · found in review 1 · fixed in review 2: `if (!cfg) return DEFAULTS`')
    expect(body).toContain('**Ignored by developers**\n\n- F3 · LOW – Timeout is a magic number · `src/net/client.ts:17` · found in review 1 · ignored by Jane Doe after review 1: "I\'ll leave the timeout one."')
    expect(body).toContain('**Original text of fixed, ignored and parked findings**\n\n- F1: loadConfig() returns undefined')
    expect(body).toContain('- F3: 30000 is repeated in two places.')
    expect(body).toContain('- Review 2 · 9f8e7d6 · 1 new · 1 fixed · 1 ignored by developers · 2 open')
    expect(body.trimEnd().split('\n').pop()).toMatch(/^\*inline-state v2 n=2 c=a1b2c3d4e5f6,9f8e7d6c5b4a x=a1b2c3d4e5f6:F2 o=a1b2c3d4e5f6:F1.F2.F3 i=4 s=5022 chk=[0-9a-f]{16}\*$/)
    const back = parseCompactBody(body)
    expect(back.findings.find(f => f.id === 'F2')!.base).toBe(A)
    expect(back.findings.find(f => f.id === 'F4')!.base).toBe(B)
    expect(back.findings.find(f => f.id === 'F1')!.body).toBe(F1.body)
  })

  it('notes hold a one-sentence gist, a returning row shows it, and old full-text notes still parse', () => {
    const first = 'The loop retries forever.'
    const long = `${first} Every attempt reuses the same delay, so a dead upstream is hammered until the process is restarted by an operator.`
    const noSentence = 'x'.repeat(400)
    const fixed = (f: Finding, body: string): Finding => ({ ...f, status: 'fixed', closed: 2, evidence: 'e', body })
    const out = composeCompact(base({
      findings: [fixed(F1, long), fixed(F2, noSentence)], ledger: { ids: 2, seen: 0, dropped: 0 }, head12: B, baseDefault: B, state: { n: 2, commits: [A, B] }, history: [], historyText: '2 fixed',
    }))
    expect(out.body).toContain(`- F1: ${first}\n`)
    expect(out.body).not.toContain('hammered')
    const f2Note = /^- F2: (.*)$/m.exec(out.body)![1]
    expect(f2Note).toHaveLength(160)
    expect(f2Note.endsWith('…')).toBe(true)
    expect(verifyAny(out.body, 'acc-1')?.version).toBe(2)

    const back = parseCompactBody(out.body)
    expect(back.findings.find(f => f.id === 'F1')!.body).toBe(first)
    const reopened = back.findings.map(f => (f.id === 'F1' ? { ...f, status: 'reopened' as const, closed: 3, by: 'Jane Doe', evidence: undefined } : f))
    const again = composeCompact(base({ findings: reopened, ledger: back.ledger, head12: B, baseDefault: B, state: { n: 3, commits: [A, B] }, history: [], historyText: '1 reopened' }))
    expect(again.body).toContain(`#### F1 · HIGH – ${F1.title}`)
    expect(again.body).toContain(`\n  ${first}\n`)

    const legacy = out.body.replace(`- F1: ${first}`, `- F1: ${long}`)
    expect(parseCompactBody(legacy).findings.find(f => f.id === 'F1')!.body).toBe(long)
  })

  it('writes b when the rows are not on the last recorded commit, and u for rows with no known base', () => {
    const out = composeCompact(base({
      findings: [F1, { ...F2, base: undefined, baseUnknown: true }, { ...F3, base: B }], head12: B, baseDefault: B, state: { n: 1, commits: [A] },
    }))
    expect(out.body.trimEnd().split('\n').pop()).toMatch(/^\*inline-state v2 n=1 c=a1b2c3d4e5f6 b=9f8e7d6c5b4a x=a1b2c3d4e5f6:F1 u=F2 o=a1b2c3d4e5f6:F1.F2.F3 i=3 chk=[0-9a-f]{16}\*$/)
    expect(out.body).toContain('#### F2 · MEDIUM – Retry loop never backs off\n`src/jobs/sync.ts:120-131` · found in review 1 · a1b2c3d\n')
    const back = parseCompactBody(out.body)
    expect(back.findings.map(f => [f.id, f.base, f.baseUnknown])).toEqual([['F1', A, undefined], ['F2', undefined, true], ['F3', B, undefined]])
  })

  it('migrates open rows without a title to the placeholder and drops closed ones without text', () => {
    const titleless: Finding = { id: 'F5', k: 5, severity: 'LOW', found: 0, status: 'open', file: 'src/a.ts', lines: '3', base: A, opened: A }
    const gone: Finding = { id: 'F6', k: 6, severity: 'LOW', found: 0, status: 'fixed', short: true }
    const out = composeCompact(base({ findings: [titleless, gone], ledger: { ids: 6, seen: 0, dropped: 0 } }))
    expect(out.body).toContain('#### F5 · LOW – (title not recorded)')
    expect(out.body).not.toContain('F6 ·')
    expect(out.body).toContain('i=6')
    expect(parseCompactBody(out.body).findings.map(f => [f.id, f.title])).toEqual([['F5', undefined]])
  })

  it('a clean PR and rows with nothing open', () => {
    const clean = composeCompact(base({ historyText: 'no new findings' })).body
    expect(sig(clean)).toBe(`### Review findings\n\nNo open findings in this review. A human review is still required.\n\n---\n\n**Review history**\n\n- Review 1 · a1b2c3d · no new findings\n\n*inline-state v2 n=1 c=${A} i=0 chk=<16 hex>*`)
    const closed = composeCompact(base({ findings: [{ ...F1, status: 'fixed', closed: 1 }] })).body
    expect(closed).toContain('No open findings in this review. A human review is still required.')
    expect(closed).toContain('AI-generated findings; a human reviewer makes the final call.')
  })

  it('a refresh keeps the history as it is', () => {
    const out = composeCompact(base({ findings: [F1], history: [`- Review 1 · ${A.slice(0, 7)} · 1 new · 1 open`], refresh: true, historyText: 'ignored' }))
    expect(out.body.match(/- Review /g)).toHaveLength(1)
  })

  it('the declined note sits under the groups and a notice carries the marker as its second line', () => {
    expect(composeCompact(base({ findings: [F1], declined: true })).body).toContain(`  ${F1.body}\n\n${PARTIAL_FILTER_LINE}\n\n*AI-generated`)
    const notice = composeCompact(base({ findings: [F1], notice: true, historyText: 'review not completed (content filter)' })).body
    expect(isNoticeSummary(notice)).toBe(true)
    expect(notice.split('\n')[2]).toBe(CONTENT_FILTER_MARKER)
    expect(notice).toContain('#### F1 ·')
  })

  it('Azure defangs HTML in model text and Bitbucket leaves it', () => {
    const html: Finding = { ...F1, title: '<img src=x onerror=1> in title', body: 'see <script>alert(1)</script>' }
    const ado = composeCompact(base({ findings: [html], footer: ADO })).body
    expect(ado).not.toContain('<img')
    expect(ado).not.toContain('<script')
    expect(parseCompactBody(ado).findings[0].body).toBe('see <script>alert(1)</script>')
    expect(composeCompact(base({ findings: [html] })).body).toContain('<script>alert(1)</script>')
  })

  it('keeps only the newest three commits in the state', () => {
    const out = composeCompact(base({ findings: [F1], state: { n: 4, commits: ['111111111111', '222222222222', '333333333333', A] }, baseDefault: A }))
    expect(parseCompactBody(out.body).commits).toEqual(['222222222222', '333333333333', A])
  })
})

const many = (n: number, severity: Finding['severity'] = 'LOW'): Finding[] =>
  Array.from({ length: n }, (_, i): Finding => ({ id: `F${i + 1}`, k: i + 1, severity, found: 1, status: 'open', title: `Distinct problem number ${i} in module ${i % 7}`, file: `src/module${i % 7}/file${i}.ts`, lines: String(10 + i), base: A, opened: A, body: `This is the one line body of finding number ${i}, long enough to take real room in the comment.` }))

describe('size ladder', () => {
  it('20 findings keep every block', () => {
    const out = composeCompact(base({ findings: many(20), ledger: { ids: 20, seen: 0, dropped: 0 } }))
    expect(out.body.length).toBeLessThanOrEqual(COMMENT_BUDGET)
    expect(out.collapsed).toBe(0)
    expect(out.body.match(/^#### F\d+ · /gm)).toHaveLength(20)
    expect(out.trim.steps).toEqual([])
  })

  it('closed rows are retired as counts, oldest first, and their numbers stay below i', () => {
    const closed = many(260).map((f): Finding => ({ ...f, status: 'fixed', closed: 2, body: 'The original explanation of this closed finding.', evidence: 'if (x) return' }))
    const out = composeCompact(base({ findings: [...closed, { ...F1, id: 'F261', k: 261 }], ledger: { ids: 261, seen: 0, dropped: 0 } }))
    expect(out.body.length).toBeLessThanOrEqual(COMMENT_BUDGET)
    expect(out.body).toContain('#### F261 · HIGH')
    expect(out.collapsed).toBeGreaterThan(0)
    expect(out.body).toMatch(/^- \d+ older fixed findings not listed$/m)
    const back = parseCompactBody(out.body)
    expect(back.retired.fixed).toBe(out.collapsed)
    expect(back.ledger.ids).toBe(261)
    expect(back.findings.find(f => f.id === 'F1')).toBeUndefined()
    expect(back.findings.find(f => f.id === 'F260')).toBeDefined()
  })

  it('retired counts add up across runs', () => {
    const closed = many(260).map((f): Finding => ({ ...f, status: 'fixed', closed: 2, body: undefined, evidence: 'if (x) return' }))
    const first = composeCompact(base({ findings: closed, ledger: { ids: 260, seen: 0, dropped: 0 } }))
    const p = parseCompactBody(first.body)
    const extra: Finding[] = Array.from({ length: 120 }, (_, i): Finding => ({ ...closed[0], id: `F${261 + i}`, k: 261 + i, title: `Another closed problem ${i}`, file: `src/extra/dir${i}/file.ts` }))
    const next = composeCompact(base({ findings: [...p.findings, ...extra], ledger: p.ledger, retired: p.retired }))
    expect(parseCompactBody(next.body).retired.fixed).toBe(p.retired.fixed + next.collapsed)
    expect(next.body.length).toBeLessThanOrEqual(COMMENT_BUDGET)
  })
})
