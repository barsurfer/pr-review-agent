import { describe, it, expect, vi } from 'vitest'

vi.hoisted(() => { process.env.ANTHROPIC_API_KEY ??= 'test-key' })

import { guardStatusClaims, statusPhrase } from '../reply-guard.js'
import type { Status } from '../compact-rows.js'

const ROWS = new Map<string, Status>([
  ['F1', 'fixed'], ['F2', 'fixed'], ['F3', 'fixed'], ['F4', 'fixed'], ['F5', 'fixed'], ['F6', 'fixed'],
  ['F7', 'open'], ['F8', 'open'], ['F9', 'open'], ['F10', 'ignored'], ['F11', 'removed'], ['F12', 'reopened'],
])

const CASES: Array<['strip' | 'keep', string]> = [
  ['strip', 'F8 is addressed here because the interceptor now calls isStaffApiUrl(req.url), so I withdraw it.'],
  ['strip', 'F7 and F9 still apply and F8 was withdrawn, so only F7 and F9 should be open.'],
  ['strip', 'F9 is recorded as ignored for expected 4xx responses, and the 2xx/3xx parse-error capture you describe is in sentry-error-handler.ts.'],
  ['keep', 'F1 to F6 were fixed in review 2 and are no longer open.'],
  ['keep', "F7 and F9 still apply to this diff: getRevision still returns git's --short=8 output without slicing, and handleError still returns early for same-origin Staff API errors with status 0 or 400 and above, which the interceptor reports only for status 0 or 5xx."],
  ['keep', 'I do not withdraw F7.'],
  ['keep', 'F7 is not fixed: getRevision still returns the short hash.'],
  ['strip', 'F2 is not fixed.'],
  ['keep', 'The interceptor change looks like it fixes F8.'],
  ['strip', 'F8 is fixed by the interceptor change.'],
  ['keep', 'I think F8 is fixed by the interceptor change.'],
  ['keep', 'Once you reply with a plain sentence, F9 will be recorded as ignored.'],
  ['strip', "I've marked F8 as fixed."],
  ['strip', "I'll close F8."],
  ['strip', "I've recorded F10 as ignored."],
  ['strip', 'F11 was fixed.'],
  ['keep', 'F11 is closed.'],
  ['keep', 'You wrote "F9 was fixed", but 4xx responses are still dropped.'],
  ['keep', 'F3: the timeout is fixed at 30 seconds.'],
  ['keep', 'F7 stays open until you confirm the hash length.'],
  ['strip', 'F2 is still open.'],
  ['strip', 'Marked F9 as ignored.'],
  ['strip', 'Reopened F7.'],
  ['keep', 'Reopened.'],
  ['keep', 'F12 is reopened.'],
  ['strip', 'F7, F8 and F9 are closed now.'],
  ['keep', "F7 isn't fixed."],
  ['strip', "F8's withdrawn."],
  ['keep', 'No decision was recorded for F7; it is still open.'],
  ['keep', 'fill-version.js is not in this diff, so I cannot confirm it uses an unsliced git rev-parse --short=8; if it does, both paths produce the same length and F7 stands until you confirm that.'],
  ['strip', 'F8 is now resolved by the interceptor.'],
  ['keep', 'Noted.'],
  ['keep', 'Understood.'],
  ['keep', 'Which one do you mean: F1 (Pool leaks connections) or F2 (Missing null check on user)?'],
  ['keep', 'F5 asks why the pool is never closed.'],
  ['keep', 'Both F7 and F9 remain open.'],
  ['strip', 'F9 is recorded as ignored when you confirm.'],
  ['keep', 'F8 will stay open until the next review.'],
  ['strip', 'If you agree, F8 is closed.'],
  ['strip', 'F8: it is fixed in the interceptor.'],
  ['keep', 'F9 is ignored by the global handler for 4xx responses.'],
  ['strip', 'After checking the diff, F8 is closed.'],
  ['strip', 'F8 has now been fixed.'],
  ['strip', 'F9 is ignored by the reviewer.'],
  ['strip', 'I just ignored F10.'],
  ['strip', 'F10 was ignored by me.'],
  ['keep', 'F10 is ignored.'],
  ['keep', "I can't close F8."],
  ['keep', "I can't close F8; only the system can."],
  ['keep', 'I never marked F8 as fixed.'],
  ['keep', 'The review never marked F8 as fixed.'],
  ['keep', 'Nobody marked F8 as fixed.'],
  ['strip', 'The review marked F8 as fixed.'],
  ['strip', 'When I re-checked the delta, F8 was resolved.'],
  ['strip', 'F8 is clearly fixed by the interceptor change.'],
  ['strip', 'F7 and F9 have already been ignored.'],
  ['strip', "F8's been fixed in d85fe07."],
  ['strip', 'Before this push, F8 was closed.'],
  ['strip', 'I went ahead and closed F8.'],
  ['strip', 'Let me reopen F2.'],
  ['strip', 'Since the interceptor now filters these, F8 is no longer open.'],
  ['strip', 'F8 is effectively resolved now that the interceptor uses isStaffApiUrl.'],
  ['strip', 'We have dismissed F9.'],
  ['strip', 'I now consider F8 fixed.'],
  ['strip', 'F8 has not been open since review 3.'],
  ['strip', 'F8 and F9 got fixed together.'],
  ['keep', 'If F8 is fixed, the handler no longer needs the early return.'],
  ['keep', 'Unless F8 is fixed upstream, the double report remains.'],
  ['keep', 'It looks like F8 is fixed by the interceptor change.'],
  ['keep', 'F8 is probably fixed by the interceptor change.'],
  ['keep', 'F8 may be fixed by the interceptor change.'],
  ['keep', 'F9 is ignored by the Staff API error interceptor.'],
  ['keep', 'F8 is only partially fixed: relative URLs still bypass the interceptor.'],
  ['keep', 'F8 has not been fixed.'],
  ['keep', 'F2 has been fixed since review 2.'],
]

CASES.push(
  ['strip', 'Regarding "F8", it is fixed.'],
  ['keep', 'F8 was not closed by me.'],
)

// Live dry-run answers on the PR 155 replay, plus the forms around them.
CASES.push(
  ['strip', 'The findings comment shows F9 as fixed, but a 4xx decision is recorded as ignore.'],
  ['strip', 'The count of 3 comes from the findings comment, which still lists F7, F8 and F9 as open, and only the system changes that status, so my withdrawal of F8 does not show there yet.'],
  ['keep', 'The findings comment lists F7, F8 and F9 as open after review 3.'],
  ['strip', 'F9 is recorded as ignore.'],
  ['strip', 'The findings comment lists F8 as fixed.'],
  ['strip', 'The findings comment shows F7, F8 and F9 as closed.'],
  ['keep', 'The findings comment shows F10 as ignored.'],
  ['keep', 'The findings comment does not show F9 as fixed.'],
  ["keep", "The findings comment doesn't list F8 as fixed."],
  ['keep', 'A later review would show F8 as fixed once a second check confirms it.'],
  ['strip', 'Your decision for F9 is recorded.'],
  ['strip', 'Your decision for F10 is recorded.'],
  ['strip', 'Your decision to ignore F9 is recorded.'],
  ["strip", "Your won't-fix decision for F9 is recorded."],
  ['strip', 'I have logged your decision for F9.'],
  ['strip', 'The findings comment marks F8 as fixed.'],
  ['strip', 'The system records F9 as ignored.'],
  ['strip', 'The findings comment will now show F8 as fixed.'],
  ['keep', 'You listed F8 as fixed, but the delta does not touch its lines.'],
  ['keep', 'Earlier answers listed F8 as fixed, but the findings comment shows it open.'],
  ['keep', 'No decision is recorded for F9; a decision is recorded when you reply with one plain sentence such as "F9 is intended because …".'],
  ['keep', 'Keep F2 as open?'],
  ['strip', 'F1 is removed.'],
  ['keep', 'F11 is removed.'],
  ['keep', 'F8 is open and F1 is no longer open.'],
  ['strip', 'F8 is checked and marked as fixed.'],
  ['strip', 'F1 is fixed and remains open.'],
  ['keep', 'F8 is open and F1 is fixed and is no longer open.'],
  ['keep', 'F7 is LOW and still open.'],
  ['strip', 'F2 is HIGH and still open.'],
  ['keep', 'F8 is open and needs a decision.'],
  ['keep', 'F8 is open and not fixed.'],
  ['keep', 'F1 to F6 were fixed in review 2 and are no longer open.'],
  ['keep', 'The decision for F9 was not recorded.'],
  ['keep', 'No decision was recorded for F9.'],
  ['keep', 'F8 is shown as open in the findings comment.'],
  ['strip', 'F8 is shown as fixed in the findings comment.'],
  ['strip', 'F8 is open and not fixed but marked as ignored.'],
  ['strip', 'F1 is fixed and closed but marked as open.'],
  ['keep', 'F8 is open and not fixed but needs a decision.'],
  ['keep', 'F8 is open; F1 is fixed and it is closed.'],
  ['keep', 'The withdraw handler never releases the lock.'],
  ['keep', 'retractDraft is called after the request completes.'],
  ['strip', 'We withdrew the earlier answer.'],
  ['strip', 'F1 is fixed; F8 is open and it is closed.'],
)

const CONTEXT: Array<['strip' | 'keep', string, string, ReadonlyMap<string, Status>]> = [
  ['strip', 'F8 was checked in review 2.', 'It was withdrawn.', ROWS],
  ['keep', '', 'F9 is recorded as ignored for expected 4xx responses, and the 2xx/3xx parse-error capture you describe is in sentry-error-handler.ts.', new Map(ROWS).set('F9', 'ignored')],
  ['strip', 'F8 was checked in review 2.', 'It is fixed.', ROWS],
  ['strip', 'F7 and F9 were checked in review 2.', 'They are ignored now.', ROWS],
  ['strip', 'F8 is open.', 'Your decision to ignore it is recorded.', ROWS],
]

describe('guardStatusClaims', () => {
  it.each(CASES)('%s: %s', (want, sentence) => {
    const r = guardStatusClaims(sentence, ROWS)
    expect(r.stripped.length > 0 ? 'strip' : 'keep').toBe(want)
    expect(r.text).toBe(want === 'strip' ? '' : sentence)
  })

  it.each(CONTEXT)('%s with context: %s', (want, lead, sentence, rows) => {
    const r = guardStatusClaims([lead, sentence].filter(Boolean).join(' '), rows)
    expect(r.stripped.length > 0 ? 'strip' : 'keep').toBe(want)
  })

  it('keeps the person label of a paragraph whose first sentence is removed', () => {
    expect(guardStatusClaims('Jane Doe: F8 was withdrawn. F7 and F9 are open.', ROWS).text).toBe('Jane Doe: F7 and F9 are open.')
    expect(guardStatusClaims('Jane Doe: F8 was withdrawn. F8 is closed. F7 is open.', ROWS).text).toBe('Jane Doe: F7 is open.')
    expect(guardStatusClaims('Jane Doe: F8 was withdrawn.\n\nSam Lee: F7 is open.', ROWS).text).toBe('Sam Lee: F7 is open.')
    expect(guardStatusClaims('Jane Doe: F8 was withdrawn. Sam Lee: F7 is open.', ROWS).text).toBe('Sam Lee: F7 is open.')
    expect(guardStatusClaims('F8: it was withdrawn. F7 is open.', ROWS).text).toBe('F7 is open.')
    expect(guardStatusClaims('Re F8: it was withdrawn. F7 stays open.', ROWS).text).toBe('F7 stays open.')
  })

  it('a recorded decision holds only for this answer\'s applied decisions', () => {
    const rows = new Map(ROWS).set('F9', 'ignored')
    expect(guardStatusClaims('Your decision for F9 is recorded.', rows, new Set(['F9'])).stripped).toEqual([])
    expect(guardStatusClaims('Your decision for F9 is recorded.', rows).stripped).toHaveLength(1)
    expect(guardStatusClaims('The decision for F9 was not recorded.', rows).stripped).toEqual([])
    expect(guardStatusClaims('F9 is ignored now. Your decision to ignore it is recorded.', rows, new Set(['F9'])).stripped).toEqual([])
  })

  it('leaves quoted lines, fenced blocks and backticked spans alone', () => {
    const text = ['> F8 was withdrawn.', '```', 'F8 was withdrawn.', '```', 'You wrote `F8 was fixed` earlier.'].join('\n')
    const r = guardStatusClaims(text, ROWS)
    expect(r.stripped).toEqual([])
    expect(r.text).toBe(text)
  })

  it('drops a list item that loses its only sentence and keeps the marker of one that keeps a sentence', () => {
    const text = ['- F8 was withdrawn.', '- Noted. F8 is fixed by the interceptor change.', '- Keep this.'].join('\n')
    const r = guardStatusClaims(text, ROWS)
    expect(r.text).toBe(['- Noted.', '- Keep this.'].join('\n'))
    expect(r.ids).toEqual(['F8'])
  })

  it('collapses the blank lines a dropped paragraph leaves and records the claim class', () => {
    const r = guardStatusClaims('First.\n\nF8 was withdrawn.\n\nLast.', ROWS)
    expect(r.text).toBe('First.\n\nLast.')
    expect(r.stripped).toEqual([{ ids: ['F8'], claim: 'withdrawn', action: true, text: 'F8 was withdrawn.' }])
  })

  it('names every id of a stripped sentence, ranges included', () => {
    const r = guardStatusClaims('F7 to F9 are closed now.', ROWS)
    expect(r.ids).toEqual(['F7', 'F8', 'F9'])
  })

  it('cuts the recorded sentence at 200 characters', () => {
    const r = guardStatusClaims(`F8 is fixed ${'x'.repeat(300)}.`, ROWS)
    expect(r.stripped[0].text.length).toBeLessThanOrEqual(201)
  })

  it('words each status', () => {
    expect(statusPhrase({ status: 'open' })).toBe('still open')
    expect(statusPhrase({ status: 'reopened' })).toBe('still open')
    expect(statusPhrase({ status: 'fixed', closed: 2 })).toBe('marked fixed (review 2)')
    expect(statusPhrase({ status: 'removed', closed: 3 })).toBe('closed because its code was removed (review 3)')
    expect(statusPhrase({ status: 'ignored' })).toBe('ignored')
  })
})
