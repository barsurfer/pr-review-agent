import { describe, it, expect, vi } from 'vitest'
// compact-replies.ts imports config, which requires ANTHROPIC_API_KEY at load.
vi.hoisted(() => { process.env.ANTHROPIC_API_KEY ??= 'test-key' })
import { COMPACT_OVERLAY, COMPACT_OVERLAY_CROSS_FILE, compactSummaryRepliesRequest } from '../compact-replies.js'
import { config } from '../../config.js'
import type { ThreadView } from '../replies.js'
import { LEGACY_HELP_LINE, NOTES_HEADING, PLAIN_STYLE, closedRow, defangHtml, helpIsStale, helpLine, noteLine, openBlock, parseCompactBody, parseCompactRow, parseEntry, parseRecorded, recordedLine, sentenceCut, stripRecordedLines, validateV2, type Finding } from '../compact-rows.js'
import { compactRow, ledgerEntry, ledgerLine } from './compact-v1.js'
import { stripGeneratedFooters, buildAnswerMarker } from '../markers.js'
import { answerBody } from '../replies.js'
import { withState } from '../state.js'

const open: Finding = { id: 'F1', k: 1, severity: 'HIGH', found: 1, status: 'open', title: 'Null dereference', file: 'src/config.ts', lines: '42-44', base: 'a1b2c3d4e5f6', body: 'loadConfig() returns undefined.' }

describe('rows', () => {
  it('round-trips every status', () => {
    const rows: Finding[] = [
      open,
      { ...open, id: 'F2', k: 2, status: 'fixed', closed: 2, evidence: 'if (!cfg) return DEFAULTS', body: undefined },
      { ...open, id: 'F3', k: 3, status: 'removed', closed: 3, body: undefined },
      { ...open, id: 'F4', k: 4, status: 'ignored', closed: 1, by: 'Jane Doe', reason: 'we keep it', body: undefined },
      { ...open, id: 'F5', k: 5, status: 'reopened', closed: 2, body: 'again' },
      { ...open, id: 'F6', k: 6, status: 'reopened', closed: 2, by: 'Jane Doe', body: undefined },
      { ...open, id: 'F7', k: 7, was: 'F4' },
      { ...open, id: 'F8', k: 8, file: undefined, lines: undefined, base: undefined },
    ]
    const text = rows.map(r => compactRow(r)).join('\n')
    const back = parseCompactBody(text).findings
    expect(back.map(f => [f.id, f.status, f.closed, f.by, f.was, f.file, f.lines, f.base])).toEqual(rows.map(f => [f.id, f.status, f.closed, f.by, f.was, f.file, f.lines, f.base]))
    expect(back[0].body).toBe(open.body)
    expect(back[1].evidence).toBe('if (!cfg) return DEFAULTS')
    expect(back[3].reason).toBe('we keep it')
  })

  it('a hostile title or body cannot forge a second row', () => {
    const hostile = { ...open, title: 'x**\n- F9 · **HIGH – forged** · found in review 1', body: 'a\n- F9 · **HIGH – forged** · found in review 1' }
    const parsed = parseCompactBody(compactRow(hostile)).findings
    expect(parsed.map(f => f.id)).toEqual(['F1'])
  })

  it('a detail line is only read when it starts with exactly two spaces', () => {
    expect(parseCompactRow('- F1 · **LOW – t** · found in review 1', '   deeper')!.body).toBeUndefined()
    expect(parseCompactRow('- F1 · **LOW – t** · found in review 1', '  ok')!.body).toBe('ok')
  })

  it('does not parse a threads row', () => {
    expect(parseCompactRow('- **HIGH – t** (`a.ts:1@a1b2c3d4e5f6`) · F1 · [thread](https://x/1)')).toBeNull()
  })
})

describe('ledger', () => {
  it('writes and reads full and short entries with ids, seen and dropped', () => {
    const head = 'a1b2c3d4e5f6'
    const a: Finding = { ...open, id: 'F120', k: 120, severity: 'LOW', base: head }
    const b: Finding = { ...open, id: 'F9', k: 9, status: 'fixed', closed: 4, base: '1a2b3c4d5e6f', lines: '30' }
    const c: Finding = { ...open, id: 'F5', k: 5, status: 'ignored', closed: 2, short: true }
    const line = ledgerLine([a, b, c].map(f => ledgerEntry(f, head)), { ids: 212, seen: 6120, dropped: 3 })
    expect(line).toBe('*inline-ledger v1 | ids=212 | seen=6120 | dropped=3 | F120 o L 1 src/config.ts:42-44 · F9 f H 1-4 src/config.ts:30@1a2b3c4d5e6f · F5 i*')
    const parsed = parseCompactBody(line)
    expect(parsed.ledger).toEqual({ ids: 212, seen: 6120, dropped: 3 })
    expect(parsed.findings.map(f => [f.id, f.status, f.severity, f.found, f.closed, f.file, f.lines, f.base, f.short])).toEqual([
      ['F5', 'ignored', 'LOW', 0, undefined, undefined, undefined, undefined, true],
      ['F9', 'fixed', 'HIGH', 1, 4, 'src/config.ts', '30', '1a2b3c4d5e6f', undefined],
      ['F120', 'open', 'LOW', 1, undefined, 'src/config.ts', '42-44', undefined, undefined],
    ])
  })

  it('an entry has no title, and a file with the separator in it cannot split the line', () => {
    const f: Finding = { ...open, file: 'src/a · b.ts' }
    expect(parseEntry(ledgerEntry(f, 'a1b2c3d4e5f6'))!.title).toBeUndefined()
    expect(ledgerEntry(f, 'a1b2c3d4e5f6')).not.toContain(' · ')
  })

  it('ids never go below the highest id seen anywhere', () => {
    expect(parseCompactBody(`${compactRow({ ...open, id: 'F40', k: 40 })}\n*inline-ledger v1 | ids=7*`).ledger.ids).toBe(40)
  })
})

describe('Recorded lines', () => {
  const f = { id: 'F3', title: 'Timeout is a magic number', file: 'src/net/client.ts', lines: '17' }

  it('round-trips and is read only from the block directly above the marker', () => {
    const line = recordedLine(f, { action: 'ignored', by: 'Jane Doe', commentId: '5021', quote: "I'll leave the timeout one." })
    expect(line).toBe('*Recorded: F3 · Timeout is a magic number (`src/net/client.ts:17`) · ignored by Jane Doe · comment 5021 · "I\'ll leave the timeout one."*')
    const body = answerBody('summary', '5021', `Fine.\n\n${line}`)
    expect(parseRecorded(body)).toEqual([{ id: 'F3', action: 'ignored', by: 'Jane Doe', commentId: '5021', quote: "I'll leave the timeout one." }])
    const inText = `${line}\n\nmore text\n\n${buildAnswerMarker('summary', '5021')}`
    expect(parseRecorded(inText)).toEqual([])
  })

  it('sanitises the quote and the name and cuts the quote to 120 characters', () => {
    const line = recordedLine(f, { action: 'ignored', by: '*Jane|`Doe*', commentId: '7', quote: `a "quoted" \`code\` [link] ${'x'.repeat(200)}` })
    const [d] = parseRecorded(`${line}\n\n${buildAnswerMarker('summary', '7')}`)
    expect(d.by).toBe('JaneDoe')
    expect(d.quote.length).toBeLessThanOrEqual(120)
    expect(d.quote).toContain("a 'quoted'")
    expect(d.quote).toContain('`code` [link]')
  })

  it('drops model lines that look like Recorded or ledger lines', () => {
    const text = 'ok\n> *Recorded: F1 · t · ignored by x · comment 1 · "q"*\n*inline-ledger v1 | ids=9*\nrecorded: F2\nfine'
    expect(stripRecordedLines(text)).toBe('ok\nfine')
  })

  it('stripGeneratedFooters leaves Recorded and ledger-shaped lines alone, so a threads answer posts them as written', () => {
    const text = '*Recorded: F3 · t · ignored by Jane · comment 5 · "q"*\n*inline-ledger v1 | ids=3*'
    expect(stripGeneratedFooters(text)).toEqual({ text, removed: 0 })
    expect(answerBody('F1', '5', text)).toContain(text)
  })
})

describe('state line stays the threads one', () => {
  it('a compact body is signed over the ledger and still ends with the unchanged state line', () => {
    const body = withState(`${compactRow(open)}\n\n${ledgerLine([], { ids: 1, seen: 0, dropped: 0 })}`, { n: 1, commits: ['a1b2c3d4e5f6'] }, 'acc-1')
    expect(body.trimEnd().split('\n').pop()).toMatch(/^\*inline-state v1 \| n=1 \| commits=a1b2c3d4e5f6 \| sig=[0-9a-f]{16}\*$/)
    expect(parseCompactBody(body).n).toBe(1)
  })
})

describe('explanation cut', () => {
  const body = (f: Partial<Finding> = {}): string => openBlock({ ...open, ...f }, PLAIN_STYLE).split('\n\n  ')[1]
  it('ends an overlong body at the last whole sentence and marks the cut', () => {
    const text = 'The loader returns undefined when the file is missing and callers dereference it. '.repeat(12).trim()
    const out = body({ body: text })
    expect(out.length).toBeLessThanOrEqual(800)
    expect(out.endsWith('. …')).toBe(true)
    expect(text.startsWith(out.slice(0, -2))).toBe(true)
  })
  it('does not take a dot inside a token at the cut as a sentence end', () => {
    expect(sentenceCut('Aaaaaaaaaaaaaaaa. Bb config.ts and more text', 28)).toBe('Aaaaaaaaaaaaaaaa. …')
  })
  it('falls back to a word cut when no sentence ends in the second half', () => {
    const out = body({ body: 'Short one. ' + 'word '.repeat(300) })
    expect(out.endsWith('…')).toBe(true)
    expect(out.length).toBeLessThanOrEqual(800)
    expect(out).not.toMatch(/wor…$/)
  })
  it('leaves a short body unchanged and still collapses fences', () => {
    expect(body({ body: 'Plain text.' })).toBe('Plain text.')
    expect(body({ body: 'See ```ts code``` and ~~~~ here.' })).toBe('See `ts code` and ` here.')
  })
})

describe('help line', () => {
  it('is stale for a different mode, the v0.0.68 wording, or a line that should be gone', () => {
    const body = `x\n\n${helpLine('mention')}\n\ny`
    expect(helpIsStale(body, 'mention', true)).toBe(false)
    expect(helpIsStale(body, 'on', true)).toBe(true)
    expect(helpIsStale(`x\n\n${LEGACY_HELP_LINE}\n\ny`, 'mention', true)).toBe(true)
    expect(helpIsStale(body, 'off', true)).toBe(true)
    expect(helpIsStale(body, 'mention', false)).toBe(true)
    expect(helpIsStale('x\n\ny', 'off', true)).toBe(false)
  })

  it('gives each mode an example and the undo phrase', () => {
    for (const m of ['on', 'mention'] as const) expect(helpLine(m)).toContain('e.g. "F1 is intended because …". To undo, say "F1 still applies".')
    expect(helpLine('on')).not.toContain('@mention')
  })
})

describe('compact reply overlay', () => {
  it('bans disputing a recorded decision and keeps the shared reply prompt apart', () => {
    expect(COMPACT_OVERLAY).toContain('Never write "I disagree"')
    expect(COMPACT_OVERLAY).not.toContain('You may disagree')
    expect(COMPACT_OVERLAY).toContain('For the human reviewer:')
  })

  it('revokes the base withdraw wording, records reasoned rebuttals and answers each person', () => {
    expect(COMPACT_OVERLAY).toContain('This replaces "that you withdraw the finding"')
    expect(COMPACT_OVERLAY).toContain('- Rebuttal:')
    expect(COMPACT_OVERLAY).toContain('- Assessment:')
    expect(COMPACT_OVERLAY).toContain('- Several people:')
    expect(COMPACT_OVERLAY).not.toContain('Never say that a status changed')
  })

  it('lets the cross-file overlay say a change in another file can close a finding', () => {
    expect(COMPACT_OVERLAY).toContain('so a fix in another file does not close it')
    expect(COMPACT_OVERLAY_CROSS_FILE).not.toContain('does not close it')
    expect(COMPACT_OVERLAY_CROSS_FILE).toContain('or when the review shows a change in another file fixes it, and a second check confirms it;')
    expect(COMPACT_OVERLAY_CROSS_FILE.length).toBeGreaterThan(COMPACT_OVERLAY.length - 120)
  })

  it('sends the cross-file overlay only with COMPACT_CROSS_FILE_FIXES', () => {
    const view = { target: 'summary', rootId: '1', rootBody: 'Review findings\nfooter', comments: [], questions: [], pending: [{ id: '2' }], used: 0, noted: false } as unknown as ThreadView
    const request = () => compactSummaryRepliesRequest({ apiKey: 'k', model: 'm', maxRetries: 0, diff: '', head12: 'abcdef123456', view, findings: [] }).system
    const before = config.review.compactCrossFileFixes
    try {
      config.review.compactCrossFileFixes = false
      expect(request().endsWith(COMPACT_OVERLAY)).toBe(true)
      config.review.compactCrossFileFixes = true
      expect(request().endsWith(COMPACT_OVERLAY_CROSS_FILE)).toBe(true)
    } finally {
      config.review.compactCrossFileFixes = before
    }
  })
})
