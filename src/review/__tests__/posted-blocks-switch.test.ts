import { describe, it, expect, vi } from 'vitest'
import { useLegacyFindingFormat } from '../../render/finding-renderer.js'
import { postFindings } from '../posted-findings.js'
import { renderReview, type ReviewObject } from '../formatter.js'
import { AZURE_MARKUP } from '../../render/markup.js'

useLegacyFindingFormat()

const obj: ReviewObject = { summary: 's', findings: [{ severity: 'URGENT' as never, title: '<b> t', file: 'a.ts', lines: '1', body: 'b' }], behavioral_diff: [], production_risk: [], unresolved_questions: [] }

describe('under the test-only switch', () => {
  it('keeps the list text byte for byte, with no ids, log or fallback, even where a fallback would apply', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const text = renderReview(obj)
    const r = postFindings({ base: { text }, findings: obj.findings, render: (_o, p) => renderReview(obj, { posted: p }), markup: AZURE_MARKUP, previous: [] })
    expect(r).toEqual({ text })
    expect(log).not.toHaveBeenCalled()
    log.mockRestore()
  })
})
