import { describe, it, expect } from 'vitest'
import { COMPACT_HEADER, SUMMARY_LEAD, SUMMARY_MAX, helpLine, parseCompactBody, parseSummaryLine } from '../compact-rows.js'

export interface SummaryHarness {
  setJudged(text: string): void
  setFlag(on: boolean | undefined): void
  first(clean?: boolean): Promise<void>
  rereview(): Promise<void>
  quietPush(): Promise<void>
  refresh(): Promise<void>
  refused(): Promise<void>
  body(): string
  record(): Record<string, any>
  reviewerCalls(): number
  signed(body: string): boolean
}

const A = 'The change moves pool handling into a helper and adds a timeout.'
const B = 'The follow-up commit narrows the timeout and drops the retry loop.'
const underHeader = (body: string): string[] => body.split('\n').filter(l => l.trim() !== '').slice(0, 3)

export function summaryScenarios(h: SummaryHarness): void {
  describe('compact summary (COMPACT_SUMMARY)', () => {
    it('on, first review: the summary is the first line under the header, before the help line', async () => {
      h.setFlag(true)
      h.setJudged(A)
      await h.first()
      const lines = underHeader(h.body())
      expect(lines[0]).toBe(COMPACT_HEADER)
      expect(lines[1]).toBe(`${SUMMARY_LEAD}${A}`)
      expect(lines[2]).toBe(helpLine('mention'))
      expect(parseSummaryLine(h.body())).toBe(A)
      expect(h.signed(h.body())).toBe(true)
      expect(parseCompactBody(h.body()).findings.map(f => f.id)).toEqual(['F1', 'F2', 'F3'])
      expect(h.record().inline.compact.summary).toBe(true)
    })

    it('on, re-review: the summary is replaced by the new one', async () => {
      h.setFlag(true)
      h.setJudged(A)
      await h.first()
      h.setJudged(B)
      await h.rereview()
      expect(parseSummaryLine(h.body())).toBe(B)
      expect(h.body()).not.toContain(A)
      expect(h.signed(h.body())).toBe(true)
    })

    it('on, no-call run (nothing reviewable changed): the summary is carried and the reviewer is not called', async () => {
      h.setFlag(true)
      h.setJudged(A)
      await h.first()
      h.setJudged(B)
      await h.quietPush()
      expect(h.reviewerCalls()).toBe(0)
      expect(parseSummaryLine(h.body())).toBe(A)
      expect(h.signed(h.body())).toBe(true)
      expect(h.record().inline.compact.summary).toBe(true)
    })

    it('on, refresh run (a recorded decision): the summary is carried', async () => {
      h.setFlag(true)
      h.setJudged(A)
      await h.first()
      await h.refresh()
      expect(parseCompactBody(h.body()).findings.find(f => f.id === 'F3')?.status).toBe('ignored')
      expect(parseSummaryLine(h.body())).toBe(A)
      expect(h.signed(h.body())).toBe(true)
    })

    it('on, notice: no summary, and the next real review writes one again', async () => {
      h.setFlag(true)
      h.setJudged(A)
      await h.first()
      await h.refused()
      expect(parseSummaryLine(h.body())).toBeUndefined()
      expect(h.body()).not.toContain(SUMMARY_LEAD)
      expect(h.record().inline.compact.summary).toBeUndefined()
      h.setJudged(B)
      await h.rereview()
      expect(parseSummaryLine(h.body())).toBe(B)
    })

    it('on, clean PR: the summary sits above the no-findings message', async () => {
      h.setFlag(true)
      await h.first(true)
      const body = h.body()
      expect(parseSummaryLine(body)).toBeTruthy()
      expect(body.indexOf(SUMMARY_LEAD)).toBeGreaterThan(body.indexOf(COMPACT_HEADER))
      expect(body.indexOf(SUMMARY_LEAD)).toBeLessThan(body.indexOf('No open findings in this review.'))
    })

    it('on, long summary: cut at a whole word with an ellipsis', async () => {
      h.setFlag(true)
      h.setJudged(`${'wordy '.repeat(200)}end.`)
      await h.first()
      const text = parseSummaryLine(h.body())!
      expect(text.length).toBeLessThanOrEqual(SUMMARY_MAX)
      expect(text.endsWith('wordy…')).toBe(true)
    })

    it.each([[false], [undefined]])('off (%s): no summary line anywhere and no record key', async flag => {
      h.setFlag(flag)
      h.setJudged(A)
      await h.first()
      await h.rereview()
      expect(h.body()).not.toContain(SUMMARY_LEAD)
      expect(h.body().startsWith(`${COMPACT_HEADER}\n\n*Reply here`)).toBe(true)
      expect(h.record().inline.compact.summary).toBeUndefined()
    })

    it('turned off after being on: the next write drops the summary', async () => {
      h.setFlag(true)
      h.setJudged(A)
      await h.first()
      h.setFlag(false)
      await h.refresh()
      expect(h.body()).not.toContain(SUMMARY_LEAD)
    })
  })
}
