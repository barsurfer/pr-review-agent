import { describe, it, expect } from 'vitest'
import { composeCompact, type CompactInput } from '../compact-compose.js'
import { parseCompactBody, type Finding } from '../compact-rows.js'
import { verify } from '../state.js'
import { COMMENT_BUDGET } from '../../review/suggested-fix.js'
import { PARTIAL_FILTER_LINE, isNoticeSummary, CONTENT_FILTER_MARKER } from '../../review/content-filter.js'

const A = 'a1b2c3d4e5f6'
const B = '9f8e7d6c5b4a'
const sig = (s: string): string => s.replace(/sig=[0-9a-f]{16}/, 'sig=<16 hex>')

const F1: Finding = { id: 'F1', k: 1, severity: 'HIGH', found: 1, status: 'open', title: 'Null dereference when the config file is missing', file: 'src/config.ts', lines: '42-44', base: A, body: 'loadConfig() returns undefined and line 44 reads cfg.timeout without a check.' }
const F2: Finding = { id: 'F2', k: 2, severity: 'MEDIUM', found: 1, status: 'open', title: 'Retry loop never backs off', file: 'src/jobs/sync.ts', lines: '120-131', base: A, body: 'Every 5xx is retried at once.' }
const F3: Finding = { id: 'F3', k: 3, severity: 'LOW', found: 1, status: 'open', title: 'Timeout is a magic number', file: 'src/net/client.ts', lines: '17', base: A, body: '30000 is repeated in two places.' }

const base = (over: Partial<CompactInput>): CompactInput => ({
  findings: [], newIds: new Set(), ledger: { ids: 0, seen: 0, dropped: 0 }, history: [], historyText: 'no findings', head12: A, state: { n: 1, commits: [A] }, agentId: 'acc-1', ...over,
})

describe('layout', () => {
  it('first review (4.1)', () => {
    const out = composeCompact(base({ findings: [F1, F2, F3], newIds: new Set(['F1', 'F2', 'F3']), ledger: { ids: 3, seen: 0, dropped: 0 }, historyText: '3 findings · 3 new · 3 open' }))
    expect(sig(out.body)).toBe([
      '### Review findings',
      '',
      '*Mention this bot in a reply to ask about a finding or to say you will not change it.*',
      '',
      '**Findings**',
      '',
      '- F1 · **HIGH – Null dereference when the config file is missing** (`src/config.ts:42-44@a1b2c3d4e5f6`) · found in review 1',
      '  loadConfig() returns undefined and line 44 reads cfg.timeout without a check.',
      '- F2 · **MEDIUM – Retry loop never backs off** (`src/jobs/sync.ts:120-131@a1b2c3d4e5f6`) · found in review 1',
      '  Every 5xx is retried at once.',
      '- F3 · **LOW – Timeout is a magic number** (`src/net/client.ts:17@a1b2c3d4e5f6`) · found in review 1',
      '  30000 is repeated in two places.',
      '',
      '### Review History',
      '- Review 1 · a1b2c3d4e5f6 · 3 findings · 3 new · 3 open',
      '',
      '*"This verdict is opinionated and must be validated by a human reviewer."*',
      '',
      '*inline-ledger v1 | ids=3*',
      '',
      '*inline-state v1 | n=1 | commits=a1b2c3d4e5f6 | sig=<16 hex>*',
    ].join('\n'))
    expect(verify(out.body, 'acc-1')).toEqual({ n: 1, commits: [A] })
  })

  it('a re-review with fixed and ignored groups (4.2)', () => {
    const fixed: Finding = { ...F1, status: 'fixed', closed: 2, evidence: 'if (!cfg) return DEFAULTS', body: undefined, base: B }
    const ignored: Finding = { ...F3, status: 'ignored', closed: 1, by: 'Jane Doe', reason: "I'll leave the timeout one.", body: undefined, base: B }
    const f4: Finding = { id: 'F4', k: 4, severity: 'HIGH', found: 2, status: 'open', title: 'SQL built from request input', file: 'src/api/users.ts', lines: '88', base: B, body: 'Pass it as a parameter.' }
    const out = composeCompact(base({ findings: [fixed, { ...F2, base: B }, ignored, f4], newIds: new Set(['F4']), ledger: { ids: 4, seen: 5022, dropped: 0 }, head12: B, state: { n: 2, commits: [A, B] }, history: ['- Review 1 · ' + A + ' · 3 findings · 3 new · 3 open'], historyText: '1 finding · 1 new · 1 fixed · 1 ignored by developers · 2 open' }))
    const body = out.body
    expect(body.indexOf('- F4')).toBeLessThan(body.indexOf('- F2'))
    expect(body).toContain('**Fixed**\n\n- F1 · **HIGH – Null dereference when the config file is missing** (`src/config.ts:42-44@9f8e7d6c5b4a`) · found in review 1 · fixed in review 2\n  Evidence: `if (!cfg) return DEFAULTS`')
    expect(body).toContain('**Ignored by developers**\n\n- F3 · **LOW – Timeout is a magic number** (`src/net/client.ts:17@9f8e7d6c5b4a`) · found in review 1 · ignored by Jane Doe after review 1\n  Reason: "I\'ll leave the timeout one."')
    expect(body).toContain('*inline-ledger v1 | ids=4 | seen=5022*')
    expect(body).toContain('- Review 2 · 9f8e7d6c5b4a · 1 finding · 1 new · 1 fixed · 1 ignored by developers · 2 open')
  })

  it('a clean PR (4.3) and rows with nothing open', () => {
    expect(sig(composeCompact(base({ historyText: 'no findings' })).body)).toContain('### Review findings\n\nNo findings.\n\n### Review History\n- Review 1 · ' + A + ' · no findings')
    const closed = composeCompact(base({ findings: [{ ...F1, status: 'fixed', closed: 1, body: undefined }] })).body
    expect(closed).toContain('**Findings**\n\nNo open findings.')
    expect(closed).not.toContain('No findings.')
  })

  it('a refresh keeps the history as it is', () => {
    const out = composeCompact(base({ findings: [F1], history: ['- Review 1 · ' + A + ' · 1 finding · 1 new · 1 open'], refresh: true, historyText: 'ignored' }))
    expect(out.body.match(/- Review /g)).toHaveLength(1)
  })

  it('the declined note sits under the groups and a notice carries the marker as its second line', () => {
    expect(composeCompact(base({ findings: [F1], declined: true })).body).toContain(`${F1.body}\n\n${PARTIAL_FILTER_LINE}\n\n### Review History`)
    const notice = composeCompact(base({ findings: [F1], notice: true, historyText: 'review not completed (content filter)' })).body
    expect(isNoticeSummary(notice)).toBe(true)
    expect(notice.split('\n')[2]).toBe(CONTENT_FILTER_MARKER)
    expect(notice).toContain('- F1 ·')
  })
})

const many = (n: number, severity: Finding['severity'] = 'LOW'): Finding[] =>
  Array.from({ length: n }, (_, i): Finding => ({ id: `F${i + 1}`, k: i + 1, severity, found: 1, status: 'open', title: `Distinct problem number ${i} in module ${i % 7}`, file: `src/module${i % 7}/file${i}.ts`, lines: String(10 + i), base: A, body: `This is the one line body of finding number ${i}, long enough to take real room in the comment.` }))

describe('size ladder', () => {
  it('100 findings keep every title', () => {
    const out = composeCompact(base({ findings: many(100), ledger: { ids: 100, seen: 0, dropped: 0 } }))
    expect(out.body.length).toBeLessThanOrEqual(COMMENT_BUDGET)
    expect(out.collapsed).toBe(0)
    expect(out.body.match(/^- F\d+ · \*\*/gm)).toHaveLength(100)
  })

  it('260 findings collapse the cheapest rows into the ledger, keeping state', () => {
    const findings = [...many(260), { ...F1, id: 'F261', k: 261 }]
    const out = composeCompact(base({ findings, ledger: { ids: 261, seen: 0, dropped: 0 } }))
    expect(out.body.length).toBeLessThanOrEqual(COMMENT_BUDGET)
    expect(out.collapsed).toBeGreaterThan(0)
    expect(out.body).toMatch(/- \d+ more LOW findings without details, listed in the ledger line/)
    expect(out.body).toContain('F261 · **HIGH')
    const back = parseCompactBody(out.body).findings
    expect(back).toHaveLength(261)
    expect(back.find(f => f.id === 'F261')!.title).toBeDefined()
  })

  it('closed findings collapse before open ones', () => {
    const closed = many(260).map((f): Finding => ({ ...f, status: 'fixed', closed: 2, body: undefined, evidence: 'if (x) return' }))
    const out = composeCompact(base({ findings: [...closed, { ...F1, id: 'F261', k: 261 }], ledger: { ids: 261, seen: 0, dropped: 0 } }))
    expect(out.body).toContain('F261 · **HIGH')
    expect(out.body).toMatch(/- \d+ fixed findings without details, listed in the ledger line/)
  })

  it('the hard cap shortens the oldest closed entries, counts them as dropped and never drops an open one', () => {
    const open = many(450).map((f): Finding => ({ ...f, file: `src/some/deeper/module${f.k % 9}/component-${f.k}/index.ts` }))
    const closed = many(300).map((f, i): Finding => ({ ...f, id: `F${451 + i}`, k: 451 + i, status: 'fixed', closed: 2, body: undefined, file: `src/some/deeper/module${i % 9}/component-x${i}/index.ts` }))
    const out = composeCompact(base({ findings: [...open, ...closed], ledger: { ids: 750, seen: 0, dropped: 0 } }))
    expect(out.body.length).toBeLessThanOrEqual(COMMENT_BUDGET)
    expect(out.dropped).toBeGreaterThan(0)
    const back = parseCompactBody(out.body)
    expect(back.ledger.dropped).toBe(out.dropped)
    expect(back.findings.filter(f => f.status === 'open')).toHaveLength(450)
    expect(back.findings.filter(f => f.short).every(f => f.status === 'fixed')).toBe(true)
    expect(back.ledger.ids).toBe(750)
  })

  it('when even the ledger cannot fit, new findings are only counted, no ids are used and open ones stay', () => {
    const old = many(450).map((f): Finding => ({ ...f, file: `src/features/module${f.k % 9}/component${f.k}.ts`, severity: 'MEDIUM' }))
    const fresh = many(250).map((f, i): Finding => ({ ...f, id: `F${451 + i}`, k: 451 + i, file: `src/features/modulen${i % 9}/component${i}.ts` }))
    const out = composeCompact(base({ findings: [...old, ...fresh], newIds: new Set(fresh.map(f => f.id)), ledger: { ids: 450, seen: 0, dropped: 0 } }))
    expect(out.body.length).toBeLessThanOrEqual(COMMENT_BUDGET)
    expect(out.ledgerFull).toBe(true)
    expect(out.unlisted).toBeGreaterThan(0)
    expect(out.body).toMatch(/\d+ more new findings? could not be listed because this comment is full\./)
    const back = parseCompactBody(out.body)
    expect(back.findings.filter(f => f.status === 'open').length).toBe(450 + 250 - out.unlisted)
    expect(back.findings.slice(0, 450).every(f => f.k <= 450)).toBe(true)
  })
})

describe('state survives the trim across runs', () => {
  const long = (n: number, from = 1): Finding[] =>
    Array.from({ length: n }, (_, i): Finding => ({ id: `F${from + i}`, k: from + i, severity: 'LOW', found: 1, status: 'open', title: `Distinct problem number ${i} in module ${i % 7}`, file: `src/some/deeper/module${i % 9}/component-${from + i}/index.ts`, lines: String(10 + i), base: A, body: 'One line body that takes real room in the comment for this finding.' }))
  const again = (body: string, over: Partial<CompactInput>) => {
    const p = parseCompactBody(body)
    return composeCompact(base({ findings: p.findings, ledger: p.ledger, ...over }))
  }

  it('a title-less or short entry never renders as a head row, and a shifted collapse window loses nothing', () => {
    let out = composeCompact(base({ findings: long(300), ledger: { ids: 300, seen: 0, dropped: 0 } }))
    expect(out.collapsed).toBeGreaterThan(0)
    for (let run = 0; run < 3; run++) {
      const p = parseCompactBody(out.body)
      const open = p.findings.filter(f => f.status === 'open' && f.title !== undefined)
      // The last titled open row becomes fixed, which moves the collapse window by one.
      if (open.length) Object.assign(open[open.length - 1], { status: 'fixed', closed: 2, evidence: 'x = 1', body: undefined })
      out = composeCompact(base({ findings: p.findings, ledger: p.ledger }))
      expect(out.body).not.toMatch(/– \*\*/)
      expect(out.body.length).toBeLessThanOrEqual(COMMENT_BUDGET)
      const back = parseCompactBody(out.body).findings
      expect(back.map(f => f.id)).toEqual(Array.from({ length: 300 }, (_, i) => `F${i + 1}`))
    }
  })

  it('the hard cap keeps short entries short across runs, never reuses ids and never drops an open entry', () => {
    const open = long(450)
    const closed = long(300, 451).map((f): Finding => ({ ...f, status: 'fixed', closed: 2, body: undefined }))
    let out = composeCompact(base({ findings: [...open, ...closed], ledger: { ids: 750, seen: 0, dropped: 0 } }))
    expect(out.dropped).toBeGreaterThan(0)
    const dropped = out.dropped
    const fresh: Finding = { ...long(1, 751)[0], found: 2 }
    out = again(out.body, { newIds: new Set(['F751']) })
    const p = parseCompactBody(out.body)
    expect(p.findings.filter(f => f.status === 'open')).toHaveLength(450)
    expect(out.dropped).toBe(parseCompactBody(out.body).findings.filter(f => f.short).length)
    expect(out.dropped).toBeGreaterThanOrEqual(dropped)
    expect(p.ledger.ids).toBe(750)
    const next = composeCompact(base({ findings: [...p.findings, fresh], newIds: new Set(['F751']), ledger: p.ledger, state: { n: 2, commits: [A, B] } }))
    const back = parseCompactBody(next.body)
    expect(back.ledger.ids).toBe(751)
    expect(next.dropped).toBe(back.findings.filter(f => f.short).length)
    expect(back.ledger.dropped).toBe(next.dropped)
    expect(back.findings.filter(f => f.short).every(f => f.status === 'fixed')).toBe(true)
    expect(back.findings.filter(f => f.status === 'open').length + next.unlisted).toBe(451)
  })

  it('unlisted new findings are reported in the result', () => {
    const old = long(450).map((f): Finding => ({ ...f, severity: 'MEDIUM' }))
    const fresh = long(250, 451)
    const out = composeCompact(base({ findings: [...old, ...fresh], newIds: new Set(fresh.map(f => f.id)), ledger: { ids: 450, seen: 0, dropped: 0 } }))
    expect(out.unlisted).toBeGreaterThan(0)
    expect(out.ledgerFull).toBe(true)
  })
})
