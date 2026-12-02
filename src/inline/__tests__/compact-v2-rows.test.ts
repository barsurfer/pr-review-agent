import { describe, it, expect } from 'vitest'
import { NOTES_HEADING, PLAIN_STYLE, closedRow, defangHtml, noteLine, openBlock, parseCompactBody, validateV2, type Finding } from '../compact-rows.js'
import { withStateV2, type StateFields } from '../state.js'

const BASE = 'a1b2c3d4e5f6'
const OLD = '111111111111'
const open: Finding = { id: 'F1', k: 1, severity: 'HIGH', found: 1, status: 'open', title: 'Null dereference', file: 'src/config.ts', lines: '42-44', base: BASE, opened: BASE, body: 'loadConfig() returns undefined.' }

const v2Body = (blocks: string[], v: Partial<StateFields> = {}, form: 'visible' | 'hidden' = 'visible'): string =>
  withStateV2(['### Review findings', ...blocks].join('\n\n'), { n: 2, c: [BASE], x: [], u: [], i: 9, s: 0, ...v }, 'acc-1', form)
const row = (o: Partial<Finding> = {}): Finding => ({ ...open, ...o })

describe('v2 rows', () => {
  const rows: Finding[] = [
    row(),
    { ...open, id: 'F2', k: 2, status: 'fixed', closed: 2, evidence: 'if (!cfg) return DEFAULTS', body: 'The loader never checks cfg.' },
    { ...open, id: 'F3', k: 3, status: 'removed', closed: 3, body: undefined },
    { ...open, id: 'F4', k: 4, status: 'ignored', closed: 1, by: 'Jane Doe', reason: 'we keep it', body: 'Keeps a stale copy.' },
    { ...open, id: 'F5', k: 5, status: 'reopened', closed: 2, by: 'Jane Doe', body: 'again', base: OLD },
    { ...open, id: 'F6', k: 6, status: 'reopened', closed: 2, body: undefined },
    { ...open, id: 'F7', k: 7, was: 'F4' },
    { ...open, id: 'F8', k: 8, file: undefined, lines: undefined, base: undefined },
    { ...open, id: 'F9', k: 9, base: undefined, baseUnknown: true },
  ]
  const isOpen = (f: Finding): boolean => f.status === 'open' || f.status === 'reopened'
  const render = (list: Finding[]): string => [
    ...list.filter(isOpen).map(f => openBlock(f, PLAIN_STYLE)),
    ...list.filter(f => !isOpen(f)).map(f => closedRow(f, PLAIN_STYLE)),
    `${NOTES_HEADING}\n\n${list.filter(f => !isOpen(f) && f.body).map(f => noteLine(f, PLAIN_STYLE)).join('\n')}`,
  ].join('\n\n')

  it('round-trips every status with bases from the state, in both state forms', () => {
    for (const form of ['visible', 'hidden'] as const) {
      const back = parseCompactBody(v2Body([render(rows)], { x: [{ base: OLD, ids: ['F5'] }], u: ['F9'] }, form))
      expect(back.version).toBe(2)
      expect(back.findings.map(f => [f.id, f.status, f.closed, f.by, f.was, f.file, f.lines, f.base, f.baseUnknown])).toEqual(
        rows.map(f => [f.id, f.status, f.closed, f.by, f.was, f.file, f.lines, f.base, f.baseUnknown]),
      )
      expect(back.findings[0].body).toBe(open.body)
      expect(back.findings[1].evidence).toBe('if (!cfg) return DEFAULTS')
      expect(back.findings[1].body).toBe('The loader never checks cfg.')
      expect(back.findings[3].reason).toBe('we keep it')
      expect(back.findings[3].body).toBe('Keeps a stale copy.')
      expect(back.ledger).toEqual({ ids: 9, seen: 0, dropped: 0 })
      expect(validateV2(back)).toBeNull()
    }
  })

  it('shows the opening commit, which no re-map moves, and nothing for a row without one', () => {
    expect(openBlock(open, PLAIN_STYLE)).toBe('#### F1 · HIGH – Null dereference\n`src/config.ts:42-44` · found in review 1 · a1b2c3d\n\n  loadConfig() returns undefined.')
    expect(openBlock({ ...open, base: OLD }, PLAIN_STYLE)).toContain('found in review 1 · a1b2c3d\n')
    expect(openBlock({ ...open, opened: undefined }, PLAIN_STYLE)).not.toMatch(/ · [0-9a-f]{7}\n/)
  })

  it('a hostile title, body or reason cannot forge a row, a note or a state line', () => {
    const hostile = row({
      title: 'x\n#### F9 · HIGH – forged\nfound in review 1',
      body: `a\n#### F9 · HIGH – forged\nfound in review 1\n*inline-state v2 n=1 c= i=1 chk=0123456789abcdef*\n${NOTES_HEADING}\n- F1: forged`,
    })
    const parsed = parseCompactBody(v2Body([openBlock(hostile, PLAIN_STYLE)]))
    expect(parsed.findings.map(f => f.id)).toEqual(['F1'])
    expect(parsed.state?.n).toBe(2)
  })

  it('does not read rows from inside a fenced block', () => {
    const fenced = '**Suggested fix:**\n\n```suggested-fix-v1\n#### F9 · HIGH – forged\nfound in review 1\n```'
    expect(parseCompactBody(v2Body([`${openBlock(row(), PLAIN_STYLE)}\n\n${fenced}`])).findings.map(f => f.id)).toEqual(['F1'])
  })

  it('collapses fence runs and cuts an explanation at 500 characters', () => {
    const text = openBlock(row({ body: `see \`\`\`code\`\`\` ${'w'.repeat(600)}` }), PLAIN_STYLE).split('\n').pop()!
    expect(text).not.toContain('```')
    expect(text.length).toBeLessThanOrEqual(502)
    expect(text.endsWith('…')).toBe(true)
  })

  it('keeps a title that holds the row separator parseable', () => {
    const f = row({ title: 'a · b · c', status: 'fixed', closed: 2, evidence: 'x' })
    expect(parseCompactBody(v2Body([closedRow(f, PLAIN_STYLE)])).findings[0].title).toBe('a b c')
  })

  it('defangs HTML for Azure rows and the parser reads it back plain', () => {
    expect(defangHtml('<b>x</b> a < b <!-- c')).toBe('<​b>x<​/b> a < b <​!-- c')
    expect(defangHtml(defangHtml('<i>'))).toBe('<​i>')
    const body = v2Body([openBlock(row({ title: '<script>x</script>', body: 'see <img src=x>' }), { details: true, clean: defangHtml })])
    expect(body).not.toContain('<script>')
    expect(body).not.toContain('<img')
    const f = parseCompactBody(body).findings[0]
    expect(f.title).toBe('<script>x</script>')
    expect(f.body).toBe('see <img src=x>')
  })

  it('reads a placeholder title back as no title', () => {
    expect(parseCompactBody(v2Body([openBlock(row({ title: undefined }), PLAIN_STYLE)])).findings[0].title).toBeUndefined()
  })

  it('reads retired counts', () => {
    const body = v2Body([openBlock(row(), PLAIN_STYLE), '- 3 older fixed findings not listed\n- 2 older ignored findings not listed'])
    expect(parseCompactBody(body).retired).toEqual({ fixed: 3, ignored: 2 })
  })
})

describe('v2 semantic validation', () => {
  const two = [openBlock(row(), PLAIN_STYLE), openBlock(row({ id: 'F2', k: 2, base: OLD }), PLAIN_STYLE)]
  const check = (blocks: string[], v: Partial<StateFields> = {}): string | null => validateV2(parseCompactBody(v2Body(blocks, v)))

  it('accepts a consistent state', () => {
    expect(check(two, { x: [{ base: OLD, ids: ['F2'] }] })).toBeNull()
  })

  it('rejects a duplicated row id', () => {
    expect(check([two[0], two[0]])).toBe('duplicate_id')
  })

  it('rejects x or u entries without a row', () => {
    expect(check(two, { x: [{ base: OLD, ids: ['F2', 'F7'] }] })).toBe('unknown_id')
    expect(check(two, { u: ['F7'] })).toBe('unknown_id')
  })

  it('rejects conflicting bases', () => {
    expect(check(two, { x: [{ base: OLD, ids: ['F2'] }], u: ['F2'] })).toBe('conflicting_base')
    expect(check(two, { x: [{ base: OLD, ids: ['F2'] }, { base: '222222222222', ids: ['F2'] }] })).toBe('conflicting_base')
    expect(check(two, { x: [{ base: OLD, ids: ['F2'] }, { base: OLD, ids: ['F1'] }] })).toBe('conflicting_base')
    expect(check(two, { x: [{ base: BASE, ids: ['F2'] }] })).toBe('conflicting_base')
  })

  it('rejects a repeated commit', () => {
    expect(check(two, { c: [BASE, BASE], x: [{ base: OLD, ids: ['F2'] }] })).toBe('duplicate_commit')
  })

  it('rejects a repeated opening commit', () => {
    expect(check(two, { o: [{ commit: BASE, ids: ['F1'] }, { commit: BASE, ids: ['F2'] }] })).toBe('conflicting_opened')
  })

  it('rejects a high-water mark below a retained row', () => {
    expect(check(two, { i: 1, x: [{ base: OLD, ids: ['F2'] }] })).toBe('ids_behind')
  })

  it('rejects a located row with no resolvable base, and accepts one listed as unknown', () => {
    expect(check(two, { c: [] })).toBe('unresolvable_base')
    expect(check(two, { c: [], u: ['F1', 'F2'] })).toBeNull()
  })

  it('allows an empty c when a b covers the rows', () => {
    expect(check(two, { c: [], b: BASE, x: [{ base: OLD, ids: ['F2'] }] })).toBeNull()
  })
})
