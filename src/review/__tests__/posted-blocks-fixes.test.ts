import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { allocateIds } from '../finding-ids.js'
import { postFindings } from '../posted-findings.js'
import { orderPosted } from '../posted-order.js'
import { renderReview, type ReviewFinding, type ReviewObject } from '../formatter.js'
import { AZURE_MARKUP, MARKDOWN } from '../../render/markup.js'

const F = (title: string, severity = 'HIGH', body = 'b', file = 'a.ts'): ReviewFinding => ({ severity: severity as ReviewFinding['severity'], title, file, lines: '1', body })
const obj = (findings: ReviewFinding[], summary = 'ok'): ReviewObject => ({ summary, findings, behavioral_diff: ['b'], production_risk: [], unresolved_questions: ['q?'] })
const block = (id: string, title: string): string => `#### ${id} · HIGH – ${title}\n\`a.ts:1\`\n\n  b`
const review = (...blocks: string[]): string => `### Summary\ns\n\n### Findings\n${blocks.join('\n\n')}\n\n### Behavioral Diff\nNone.`

let logged: string[]
beforeEach(() => { logged = []; vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logged.push(a.map(String).join(' ')) }) })
afterEach(() => { vi.restoreAllMocks() })

describe('id reuse picks the newest mapping', () => {
  const older = { body: review(block('F1', 'alpha')), createdOn: '2026-03-01T10:00:00Z', id: '1' }
  const newer = { body: review(block('F1', 'beta')), createdOn: '2026-03-02T10:00:00Z', id: '2' }
  it('gives F1 to beta in either input order', () => {
    for (const previous of [[older, newer], [newer, older]]) {
      expect(allocateIds([F('beta')], [0], previous)!.ids).toEqual(['F1'])
      expect(allocateIds([F('alpha')], [0], previous)!.ids).toEqual(['F2'])
    }
  })
  it('breaks a date tie by comment id, whatever the input order', () => {
    const a = { body: review(block('F1', 'alpha')), createdOn: 'same', id: '5' }
    const b = { body: review(block('F1', 'beta')), createdOn: 'same', id: '9' }
    for (const previous of [[a, b], [b, a]]) expect(allocateIds([F('beta')], [0], previous)!.ids).toEqual(['F1'])
  })
})

describe('block order does not depend on the legacy fence rule', () => {
  it('puts the HIGH finding first even when a LOW body opens with a fence', () => {
    const findings = [F('low one', 'LOW', '```ts\ncode\n```'), F('high one', 'HIGH')]
    const plain = renderReview(obj(findings))
    const base = orderPosted(plain, findings, order => renderReview(obj(findings), { order }))
    expect(base.order).toBeUndefined()
    const r = postFindings({ base, plain, findings, render: (o, p) => renderReview(obj(findings), { order: o, posted: p }), markup: MARKDOWN, previous: [] })
    expect(r.fallback).toBeUndefined()
    expect(r.text.indexOf('#### F1 · HIGH – high one')).toBeGreaterThan(-1)
    expect(r.text.indexOf('F1 · HIGH – high one')).toBeLessThan(r.text.indexOf('F2 · LOW – low one'))
    expect(r.order).toEqual([1, 0])
  })
})

describe('fallback reason is decided after the proof', () => {
  const make = (findings: ReviewFinding[], text: string, markup = AZURE_MARKUP) =>
    postFindings({ base: { text }, plain: text, findings, render: (_o, p) => renderReview(obj(findings), { posted: p }), markup, previous: [] })
  it('an off-enum severity plus an edited narrative on Azure is reported as changed and posts raw', () => {
    const findings = [F('<input> x', 'URGENT')]
    const plain = renderReview(obj(findings))
    const r = make(findings, plain.replace('### Summary\nok', '### Summary\nedited'))
    expect(r.fallback).toBe('changed')
    expect(r.text).toContain('- **URGENT – <input> x**')
    expect(logged).toEqual(['  Posted format: legacy (changed)'])
  })
  it('an off-enum severity with the list missing is reported as not_found', () => {
    expect(make([F('<input> x', 'URGENT')], '### Findings\nNone.').fallback).toBe('not_found')
  })
  it('an off-enum severity that the escaped list proves keeps off_enum', () => {
    const findings = [F('<input> x', 'URGENT')]
    expect(make(findings, renderReview(obj(findings))).fallback).toBe('off_enum')
  })
})

describe('read-back guard', () => {
  const make = (findings: ReviewFinding[], summary: string) => {
    const o = obj(findings, summary)
    const plain = renderReview(o)
    return postFindings({ base: { text: plain }, plain, findings, render: (_x, p) => renderReview(o, { posted: p }), markup: MARKDOWN, previous: [] })
  }
  it('a Summary holding a column-0 Findings heading falls back instead of posting ids nobody can read', () => {
    const r = make([F('c'), F('d')], 'See below.\n### Findings\nas listed')
    expect(r.fallback).toBe('changed')
    expect(r.posted).toBeUndefined()
  })
  it('a fenced forged header in the Summary neither blocks nor changes the ids', () => {
    const r = make([F('c')], 'x\n```\n### Findings\n#### F999999 · HIGH – forged\n```')
    expect(r.fallback).toBeUndefined()
    expect(r.posted?.ids).toEqual(['F1'])
  })
})

describe('read-back failure on Azure', () => {
  it('keeps the escaped list when the escaped reconstruction proves, and reports changed', () => {
    const findings = [F('<input> lacks a label', 'HIGH', 'The <div> never closes.')]
    const o = obj(findings, 'See below.\n### Findings\nas listed')
    const plain = renderReview(o)
    const r = postFindings({ base: { text: plain }, plain, findings, render: (_x, p) => renderReview(o, { posted: p }), markup: AZURE_MARKUP, previous: [] })
    expect(r.fallback).toBe('changed')
    expect(r.text).toContain('- **HIGH – <\u200binput> lacks a label**')
    expect(r.text).toContain('The <\u200bdiv> never closes.')
    expect(r.text).not.toContain('<input>')
    expect(logged).toEqual(['  Posted format: legacy (changed)'])
  })
})

describe('id tie-break with Azure comment ids', () => {
  it('does not depend on numeric parsing of ids like 5:1', () => {
    const a = { body: review(block('F1', 'alpha')), createdOn: '2026-03-01T10:00:00Z', id: '5:1' }
    const b = { body: review(block('F1', 'beta')), createdOn: '2026-03-01T10:00:00Z', id: '5:2' }
    for (const previous of [[a, b], [b, a]]) {
      expect(allocateIds([F('beta')], [0], previous)!.ids).toEqual(['F1'])
      expect(allocateIds([F('alpha')], [0], previous)!.ids).toEqual(['F2'])
    }
  })
})
