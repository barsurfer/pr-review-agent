import { describe, it, expect } from 'vitest'
import { findingRenderer, renderFixBlock, canonTitle, classicLoc, flatBody, asText, TITLELESS } from '../finding-renderer.js'
import { MARKDOWN, AZURE_MARKUP, markupOf, defangHtml } from '../markup.js'
import { BlockFormat, readBlock, HEADER_SOURCE } from '../finding-parser.js'
import { formatOf, hadFindings } from '../finding-format.js'

type In = { severity: string; title: unknown; file?: unknown; lines?: unknown; body: unknown }
const block = (f: In, id = 'F1', markup = MARKDOWN, meta?: string): string =>
  findingRenderer.render({ id, ...f } as never, { kind: 'block', markup, ...(meta ? { meta } : {}) })
const section = (...blocks: string[]): string => `### Summary\nS\n\n### Findings\n${blocks.join('\n\n')}\n\n### Behavioral Diff\nNone.`
const first = (text: string) => BlockFormat.classic(text)[0]

describe('markup dialect', () => {
  it('Markdown leaves text alone and fences code', () => {
    expect(MARKDOWN.text('<b>x')).toBe('<b>x')
    expect(MARKDOWN.code('a.ts:1')).toBe('`a.ts:1`')
    expect(MARKDOWN.heading(4, 'F1 · HIGH – t')).toBe('#### F1 · HIGH – t')
  })
  it('Azure gains U+200B only after a tag-like <', () => {
    expect(AZURE_MARKUP.text('<input> a < b </p> <!-- <?x 1<2')).toBe('<\u200binput> a < b <\u200b/p> <\u200b!-- <\u200b?x 1<2')
    expect(AZURE_MARKUP.code('<a>.ts')).toBe('`<a>.ts`')
    expect(defangHtml('<div>')).toBe('<\u200bdiv>')
  })
  it('an adapter without a dialect gets Markdown', () => {
    expect(markupOf({})).toBe(MARKDOWN)
    expect(markupOf({ markup: AZURE_MARKUP })).toBe(AZURE_MARKUP)
  })
})

describe('block layout literals', () => {
  it('writes header, location line and one-line body', () => {
    expect(block({ severity: 'HIGH', title: 'Pool leaks', file: 'src/a.ts', lines: '5', body: 'Never released.' })).toBe('#### F1 · HIGH – Pool leaks\n`src/a.ts:5`\n\n  Never released.')
  })
  it('puts the meta after the location, or alone', () => {
    expect(block({ severity: 'LOW', title: 't', file: 'a.ts', lines: '', body: 'b' }, 'F2', MARKDOWN, 'was F1 (dismissed)')).toBe('#### F2 · LOW – t\n`a.ts` · was F1 (dismissed)\n\n  b')
    expect(block({ severity: 'LOW', title: 't', body: 'b' }, 'F2', MARKDOWN, 'was F1 (dismissed)')).toBe('#### F2 · LOW – t\nwas F1 (dismissed)\n\n  b')
  })
  it('omits the second line and the body when empty', () => {
    expect(block({ severity: 'LOW', title: 't', body: 'b' })).toBe('#### F1 · LOW – t\n\n  b')
    expect(block({ severity: 'LOW', title: 't', file: 'a.ts', body: '  ' })).toBe('#### F1 · LOW – t\n`a.ts`')
    expect(block({ severity: 'LOW', title: 't', body: null })).toBe('#### F1 · LOW – t')
  })
  it('needs an id', () => {
    expect(() => findingRenderer.render({ severity: 'LOW', title: 't', body: 'b' }, { kind: 'block', markup: MARKDOWN })).toThrow('block layout needs a finding id')
  })
  it('defangs Azure title and body but never the location', () => {
    expect(block({ severity: 'HIGH', title: '<input> lacks a label', file: 'src/<a>.tsx', lines: '3', body: 'The <div> never closes.' }, 'F1', AZURE_MARKUP))
      .toBe('#### F1 · HIGH – <\u200binput> lacks a label\n`src/<a>.tsx:3`\n\n  The <\u200bdiv> never closes.')
  })
  it('keeps the list layout unchanged and escapes it only with a dialect', () => {
    const f = { severity: 'HIGH' as const, title: 'T <b>', file: 'a.ts', lines: '1', body: 'x <i>' }
    expect(findingRenderer.render(f, { kind: 'list' })).toBe('- **HIGH – T <b>** (`a.ts:1`)\n  x <i>')
    expect(findingRenderer.render(f, { kind: 'list', markup: MARKDOWN })).toBe('- **HIGH – T <b>** (`a.ts:1`)\n  x <i>')
    expect(findingRenderer.render(f, { kind: 'list', markup: AZURE_MARKUP })).toBe('- **HIGH – T <\u200bb>** (`a.ts:1`)\n  x <\u200bi>')
  })
})

describe('cleaners', () => {
  it('asText', () => {
    expect([asText('a'), asText(null), asText(undefined), asText(42), asText([10, 12])]).toEqual(['a', '', '', '42', '10,12'])
  })
  it.each([
    ['', TITLELESS], ['  \u200b ', TITLELESS], ['a  b', 'a b'], ['Buffer · · x', 'Buffer x'], ['**', '*'], ['t\u200b', 't'],
  ])('canonTitle(%j)', (t, want) => expect(canonTitle(t)).toBe(want))
  it('canonTitle is idempotent on the edge titles', () => {
    for (const t of ['Buffer · · ' + 'a'.repeat(120), 'a'.repeat(170), 'x · ' + 'y'.repeat(200), '**', ' · ', '<b>', '😀'.repeat(100), '']) {
      const once = canonTitle(t)
      expect(canonTitle(once)).toBe(once)
      expect(once.length).toBeLessThanOrEqual(160)
    }
  })
  it.each([
    ['src/a.ts', '10', 'src/a.ts:10'], ['src/a.ts', '10-12', 'src/a.ts:10-12'], ['src/a.ts', '10, 12', 'src/a.ts:10-12'], ['src/a.ts', 'L10', 'src/a.ts:10'],
    ['src/a.ts', '12-10', 'src/a.ts:12-10'], ['src/a.ts', '007', 'src/a.ts:7'], ['src/a.ts', '0', 'src/a.ts:0'], ['src/a.ts', 'unknown', 'src/a.ts'],
    ['src/a.ts', 42, 'src/a.ts:42'], ['src/a.ts', [10, 12], 'src/a.ts:10-12'], ['src/a.ts', undefined, 'src/a.ts'], ['src/a.ts:10', '', 'src/a.ts:10'],
    ['src/a.ts:10', 'unknown', 'src/a.ts:10'], ['src/a.ts:10\u200b', '', 'src/a.ts:10'], ['src/a.ts:10', '20', 'src/a.ts:10:20'], ['', '10', ''], [null, 5, ''], ['  ', '3', ''],
    ['src/`a`.ts', '1', "src/'a'.ts:1"],
  ])('classicLoc(%j, %j)', (file, lines, want) => expect(classicLoc(file, lines)).toBe(want))
  it('classicLoc is idempotent', () => {
    for (const [f, l] of [['src/a.ts:10', ''], ['a.ts', '10, 12'], ['a.ts', 'unknown'], ['a.ts', '12-10']] as const) {
      const once = classicLoc(f, l)
      const m = /^(.*?)(?::(\d+(?:-\d+)?))?$/.exec(once)!
      expect(classicLoc(m[1], m[2] ?? '')).toBe(once)
    }
  })
  it('flatBody joins lines and flattens fence runs, mixed too', () => {
    expect(flatBody('a\n\n```ts\nb\n```')).toBe('a `ts b `')
    expect(flatBody('x `~`~` y ~~~~~ z')).toBe('x ` y ` z')
    const once = flatBody('``~~~js `` ````~')
    expect(flatBody(once)).toBe(once)
  })
})

describe('parser', () => {
  const f = { severity: 'HIGH', title: 'Pool leaks', file: 'src/a.ts', lines: '5', body: 'Never released.' }
  it('header source is the compact header', () => {
    expect(new RegExp(HEADER_SOURCE).test('#### F12 · LOW – x')).toBe(true)
    expect(new RegExp(HEADER_SOURCE).test('#### F0 · LOW – x')).toBe(false)
    expect(new RegExp(HEADER_SOURCE).test('#### F1 · INFO – x')).toBe(false)
  })
  it('round-trips a block', () => {
    const b = first(section(block(f)))
    expect(b.finding).toEqual({ id: 'F1', status: 'open', severity: 'HIGH', title: 'Pool leaks', body: 'Never released.', locations: [{ path: 'src/a.ts', start: 5 }] })
    expect(b.raw).toEqual({ lines: '5' })
    expect(b.meta).toBeUndefined()
  })
  it('reads ranges, spelling and path-only locations', () => {
    const at = (lines: unknown) => first(section(block({ ...f, lines })))
    expect(at('10, 12').finding.locations).toEqual([{ path: 'src/a.ts', start: 10, end: 12 }])
    expect(at('L10').finding.locations).toEqual([{ path: 'src/a.ts', start: 10 }])
    expect(at('12-10').finding.locations).toEqual([{ path: 'src/a.ts', start: 12, end: 10 }])
    expect(at('12-10').raw.lines).toBe('12-10')
    expect(at('007').finding.locations).toEqual([{ path: 'src/a.ts', start: 7 }])
    expect(at('007').raw.lines).toBe('7')
    expect(at('0').finding.locations).toEqual([{ path: 'src/a.ts', start: 0 }])
    expect(at('unknown').finding.locations).toEqual([{ path: 'src/a.ts' }])
    expect(at(42).finding.locations).toEqual([{ path: 'src/a.ts', start: 42 }])
    expect(at([10, 12]).finding.locations).toEqual([{ path: 'src/a.ts', start: 10, end: 12 }])
    expect(first(section(block({ ...f, file: 'src/a.ts:10', lines: '' }))).finding.locations).toEqual([{ path: 'src/a.ts', start: 10 }])
    expect(first(section(block({ ...f, file: 'src/a.ts:10', lines: 'unknown' }))).finding.locations).toEqual([{ path: 'src/a.ts', start: 10 }])
    expect(first(section(block({ ...f, file: 'src/a.ts:10\u200b', lines: '' }))).finding.locations).toEqual([{ path: 'src/a.ts', start: 10 }])
    expect(first(section(block({ ...f, file: undefined }))).finding.locations).toEqual([])
  })
  it('reads null and long bodies as one line', () => {
    expect(first(section(block({ ...f, body: null }))).finding.body).toBe('')
    expect(first(section(block({ ...f, body: 'a\nb\n```ts\nc\n```' }))).finding.body).toBe('a b `ts c `')
    expect(first(section(block({ ...f, body: '``~~~js' }))).finding.body).toBe('`js')
  })
  it('keeps the title through the header and the defang', () => {
    const t = 'Buffer · · ' + 'a'.repeat(120)
    expect(first(section(block({ ...f, title: t }))).finding.title).toBe(canonTitle(t))
    expect(first(section(block({ ...f, title: '<input> label' }, 'F1', AZURE_MARKUP))).finding.title).toBe('<input> label')
  })
  it('stops at the first line that is not a block', () => {
    const text = `### Summary\nS\n\n### Findings\n${block(f)}\n\n${block({ ...f, title: 'Two' }, 'F2')}\n\nNotes here.\n\n${block({ ...f, title: 'Three' }, 'F3')}`
    expect(BlockFormat.classic(text).map(b => b.finding.id)).toEqual(['F1', 'F2'])
  })
  it('pairs a fix with its own block, whatever the fence width', () => {
    for (const fence of ['```', '````', '`````']) {
      const text = section(`${block(f)}${renderFixBlock('const x = 1', fence)}`, block({ ...f, title: 'Two' }, 'F2'))
      const [a, b] = BlockFormat.classic(text)
      expect(a.finding.fix).toBe('const x = 1')
      expect(a.raw.fence).toBe(fence)
      expect(b.finding.fix).toBeUndefined()
    }
  })
  it('keeps a fix next to a body that held fence characters', () => {
    const text = section(`${block({ ...f, body: '``~~~js x' })}${renderFixBlock('a()\nb()', '```')}`)
    const [a] = BlockFormat.classic(text)
    expect(a.finding.body).toBe('`js x')
    expect(a.finding.fix).toBe('a()\nb()')
  })
  it('reads an Azure `<` title, body and fix', () => {
    const text = section(`${block({ ...f, title: '<input> x', body: 'a <div> b' }, 'F1', AZURE_MARKUP)}${renderFixBlock("el = '<div>'", '```')}`)
    const [a] = BlockFormat.classic(text)
    expect([a.finding.title, a.finding.body, a.finding.fix]).toEqual(['<input> x', 'a <div> b', "el = '<div>'"])
  })
  it('re-renders to the same bytes', () => {
    const blocks = [block(f), block({ ...f, lines: '007', title: 'Q' }, 'F2'), block({ ...f, lines: '12-10' }, 'F3'), block({ ...f, file: undefined, body: '' }, 'F4'), block({ ...f, lines: '' }, 'F5', AZURE_MARKUP)]
    const text = section(...blocks.map((b, i) => `${b}${i === 1 ? renderFixBlock('x', '````') : ''}`))
    BlockFormat.classic(text).forEach((p, i) => {
      const again = block({ severity: p.finding.severity, title: p.finding.title, file: p.finding.locations[0]?.path, lines: p.raw.lines, body: p.finding.body }, p.finding.id, i === 4 ? AZURE_MARKUP : MARKDOWN, p.meta)
      expect(again).toBe(blocks[i])
    })
  })
  it('reads a block with CRLF and zero-width characters', () => {
    const text = section(block(f)).replace(/\n/g, '\r\n').replace('#### F1', '####\u200b F1')
    expect(BlockFormat.classic(text).map(b => b.finding.id)).toEqual(['F1'])
  })
  it('readBlock returns null off a header', () => {
    expect(readBlock(['- **HIGH – t**'], 0)).toBeNull()
  })
})

describe('thread root', () => {
  it('reads the head, was and gist', () => {
    const root = `${block({ severity: 'MEDIUM', title: 'T', file: 'a.ts', lines: '2', body: 'Body here.' }, 'F3', MARKDOWN, 'was F1 (dismissed)')}${renderFixBlock('fix()', '```')}\n\n<!-- marker -->`
    expect(BlockFormat.root(root)).toEqual({ severity: 'MEDIUM', title: 'T', was: 'F1', gist: 'Body here. fix()', block: true })
  })
  it('caps the gist at 200', () => {
    expect(BlockFormat.root(`${block({ severity: 'LOW', title: 'T', body: 'w '.repeat(300) })}\n\n<!-- m -->`).gist.length).toBe(200)
  })
})

describe('dispatch', () => {
  const f = { severity: 'HIGH', title: 'T', file: 'a.ts', lines: '1', body: 'b' }
  const old = '### Summary\nS\n\n### Findings\n- **HIGH – T** (`a.ts:1`)\n  b\n\n### Behavioral Diff\nNone.'
  it('classic is new iff the first line under the first Findings heading is a header', () => {
    expect(formatOf('classic', section(block(f)))).toBe(BlockFormat)
    expect(formatOf('classic', old)).not.toBe(BlockFormat)
    expect(formatOf('classic', '### Summary\n#### F1 · HIGH – x\n\n### Findings\n- **HIGH – T**\n  b')).not.toBe(BlockFormat)
    expect(formatOf('classic', 'No findings')).not.toBe(BlockFormat)
  })
  it('a Summary holding a column-0 Findings heading makes the review legacy but still counts', () => {
    const text = `### Summary\nSee\n### Findings\nabove\n\n### Findings\n${block(f)}`
    expect(formatOf('classic', text)).not.toBe(BlockFormat)
    expect(formatOf('classic', text).classic(text)).toEqual([])
    expect(hadFindings(text)).toBe(true)
  })
  it('a root is new iff line 1 is a header', () => {
    expect(formatOf('root', `${block(f)}\n\n<!-- m -->`)).toBe(BlockFormat)
    expect(formatOf('root', '**HIGH – T**\n\nb\n\n<!-- m -->')).not.toBe(BlockFormat)
    expect(formatOf('root', '**HIGH – T**\n\nb\n\n<!-- m -->').root('**HIGH – T**\n\nb\n\n<!-- m -->')).toMatchObject({ severity: 'HIGH', title: 'T', gist: 'b' })
  })
  it('hadFindings sees either format anywhere', () => {
    expect(hadFindings(old)).toBe(true)
    expect(hadFindings(section(block(f)))).toBe(true)
    expect(hadFindings('### Findings\nNo findings.')).toBe(false)
  })
})
