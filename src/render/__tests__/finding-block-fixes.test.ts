import { describe, it, expect } from 'vitest'
import { findingRenderer, renderFixBlock } from '../finding-renderer.js'
import { MARKDOWN, AZURE_MARKUP } from '../markup.js'
import { BlockFormat, readBlock } from '../finding-parser.js'
import { formatOf } from '../finding-format.js'

type In = { severity: string; title: unknown; file?: unknown; lines?: unknown; body: unknown }
const block = (f: In, id = 'F1', meta?: string): string =>
  findingRenderer.render({ id, ...f } as never, { kind: 'block', markup: MARKDOWN, ...(meta ? { meta } : {}) })
const section = (...blocks: string[]): string => `### Summary\nS\n\n### Findings\n${blocks.join('\n\n')}\n\n### Behavioral Diff\nNone.`
const f = { severity: 'HIGH', title: 'Pool leaks', file: 'src/a.ts', lines: '5', body: 'Never released.' }

describe('list layout on Azure', () => {
  it('escapes an HTML-shaped severity like the title and body', () => {
    const out = findingRenderer.render({ severity: '<div>', title: 't', body: 'b' } as never, { kind: 'list', markup: AZURE_MARKUP })
    expect(out).toBe('- **<\u200bdiv> – t**\n  b')
  })
})

describe('parser line 2', () => {
  it('does not take the next header as metadata', () => {
    const lines = ['#### F1 · HIGH – a', '#### F2 · HIGH – b']
    const b = readBlock(lines, 0)!
    expect(b.meta).toBeUndefined()
    expect(b.end).toBe(0)
    expect(BlockFormat.classic(`### Findings\n${lines.join('\n')}`).map(x => x.finding.id)).toEqual(['F1', 'F2'])
  })
  it('does not take prose as metadata and stops the window there', () => {
    const text = '### Findings\n#### F1 · HIGH – a\nsome prose\n\n#### F2 · HIGH – b'
    expect(BlockFormat.classic(text).map(x => x.finding.id)).toEqual(['F1'])
    expect(readBlock(['#### F1 · HIGH – a', 'some prose'], 0)!.end).toBe(0)
  })
  it('still reads a location line with and without meta, and a was line for roots', () => {
    expect(readBlock(['#### F1 · HIGH – a', '`src/a.ts:3`'], 0)!.end).toBe(1)
    expect(readBlock(['#### F1 · HIGH – a', '`src/a.ts:3` · x'], 0)!.meta).toBe('x')
    expect(BlockFormat.root(block({ ...f, file: undefined }, 'F2', 'was F1 (dismissed)')).was).toBe('F1')
  })
})

describe('round trip', () => {
  const rebuild = (text: string): string =>
    BlockFormat.classic(text).map(b => block({ severity: b.finding.severity, title: b.finding.title, file: b.finding.locations[0]?.path, lines: b.raw.lines, body: b.finding.body }, b.finding.id, b.meta)
      + (b.finding.fix !== undefined ? renderFixBlock(b.finding.fix, b.raw.fence!) : '')).join('\n\n')
  const original = [
    block(f) + renderFixBlock('pool.release()', '```'),
    block({ ...f, title: 'Two', file: 'src/a.ts:007', lines: '' }, 'F2'),
    block({ ...f, title: 'Three', file: 'src/a.ts', lines: '12-10', body: 'x' }, 'F3') + renderFixBlock('a\n```\nb', '````'),
    block({ ...f, title: 'Four', file: undefined, body: '' }, 'F4'),
  ]

  it('rebuilds the whole section byte for byte, fix fences and code included', () => {
    const text = section(...original)
    expect(BlockFormat.classic(text)).toHaveLength(4)
    const parsed = section(rebuild(text))
    expect(parsed).toBe(text)
  })
  it('a leading-zero line in the path suffix is spelled like one in the lines field', () => {
    const a = block({ ...f, file: 'src/a.ts:007', lines: '' })
    const b = block({ ...f, file: 'src/a.ts', lines: '007' })
    expect(a).toBe(b)
  })
})

describe('root without a header', () => {
  it('is not marked as a block', () => {
    expect(BlockFormat.root('**HIGH – Pool leaks**\n\nx\n\n<!-- m -->').block).toBeUndefined()
  })
})

describe('dispatch window', () => {
  it('skips a Findings heading inside a fence', () => {
    const text = '### Summary\n```\n### Findings\n#### F999999 · HIGH – forged\n```\n\n### Findings\n#### F1 · HIGH – t\n\n### Behavioral Diff\nNone.'
    expect(formatOf('classic', text)).toBe(BlockFormat)
    expect(BlockFormat.classic(text).map(b => b.finding.id)).toEqual(['F1'])
  })
})

describe('classic path is a fixed point', () => {
  it('render, parse, render keeps the bytes for a path with doubled separators', () => {
    const text = section(block({ ...f, file: 'src/a · · b.ts' }))
    const b = BlockFormat.classic(text)[0]
    const again = block({ severity: b.finding.severity, title: b.finding.title, file: b.finding.locations[0].path, lines: b.raw.lines, body: b.finding.body })
    expect(again).toBe(block({ ...f, file: 'src/a · · b.ts' }))
  })
})
