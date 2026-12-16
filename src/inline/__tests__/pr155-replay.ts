import { describe, it, expect } from 'vitest'
import { COMPACT_HEADER, DISCLAIMER, helpLine, parseCompactBody, parseCompactHistory } from '../compact-rows.js'
import { withStateV2 } from '../state.js'
import { buildAnswerMarker } from '../markers.js'
import type { StateForm } from '../markers.js'

export type CommentKey = 'PASTE' | 'NO_DECISION' | 'OWNER_Q' | 'ANSWER_1' | 'WHY_3' | 'DEV_B'
export interface ReplayDecision { id: string; quote: string; on: CommentKey }

export interface ReplayHarness {
  seed(upTo: 'OWNER_Q' | 'DEV_B'): void
  reply(text: string, decisions: ReplayDecision[]): void
  run(): Promise<void>
  commentId(k: CommentKey): string
  newAnswers(): string[]
  body(): string
  record(): Record<string, any>
  replySystems(): string[]
  replyCalls(): number
  signed(): boolean
}

export const DEV_A = 'Dev A'
export const DEV_B = 'Dev B'

const FIX_F7 = [
  'In getRevision, read the full HEAD hash and cut it to 8 characters, as the GIT_COMMIT branch does.',
  '    return execFileSync("git", ["rev-parse", "HEAD"], {',
  '      cwd: projectRoot,',
  '      encoding: "utf8",',
  '      stdio: ["ignore", "pipe", "ignore"],',
  '    }).trim().slice(0, 8);',
].join('\n')
const FIX_F8 = 'In sentryApiErrorInterceptor, match absolute same-origin Internal API URLs as well as relative ones, using the same isInternalApiUrl helper that handleError uses, instead of req.url.startsWith alone. The early return in handleError then only skips errors the interceptor already captures.'
const block = (code: string): string => `**Suggested fix:**\n\n\`\`\`suggested-fix-v1\n${code}\n\`\`\``

const TOP = [
  COMPACT_HEADER,
  '**Summary:** Adds feature-flagged Sentry error reporting with PII scrubbing, an Internal API error interceptor and source-map upload; safe to merge after fixing the non-5xx gap in the global error handler.',
  helpLine('on'),
  [
    '#### F7 · LOW – Release string can diverge from the app revision',
    '`scripts/upload-sentry-sourcemaps.js:27-31` · found in review 1 · 9b0152b',
    '',
    '  When GIT_COMMIT is unset, getRevision returns git\'s --short=8 output. Git treats 8 as a minimum, so an ambiguous prefix can produce a longer string such as web-app@1a2b3c4d5. The uploaded release then differs from the 8-character revision the app reports, so source maps do not match events.',
    '',
    block(FIX_F7),
  ].join('\n'),
  [
    '#### F8 · LOW – Potential: absolute same-origin Internal API errors reported by neither path',
    '`src/app/core/monitoring/sentry-error-handler.ts:12-16` · found in review 2 · 64e4068',
    '',
    '  SentryErrorHandler returns early for absolute same-origin Internal API errors, but sentryApiErrorInterceptor only matches relative URLs via req.url.startsWith. A 5xx or status-0 failure on an absolute-URL request is therefore captured by neither path. This only happens if some caller issues absolute Internal API URLs, which the diff does not show.',
    '',
    block(FIX_F8),
  ].join('\n'),
  [
    '#### F9 · LOW – Unhandled Internal API non-5xx errors never reported',
    '`src/app/core/monitoring/sentry-error-handler.ts:12-16` · found in review 2 · 64e4068',
    '',
    '  SentryErrorHandler.handleError returns early for every same-origin Internal API HttpErrorResponse, but the interceptor now reports only status 0 or 5xx. An unhandled Internal API error with another status, such as a 200 response whose JSON body fails to parse or a 4xx, reaches neither path and is dropped. Before this change the global handler captured these errors, so the gap is new.',
  ].join('\n'),
  [
    '**Fixed**',
    '',
    '- F1 · MEDIUM – Expected HTTP errors reported to Sentry · `src/app/core/http/sentry-api-error.interceptor.ts:15-19` · found in review 1 · fixed in review 2: `(error.status === 0 || error.status >= 500)`',
    '- F2 · MEDIUM – Local dev builds send to the production Sentry project · `src/environments/environment.ts:4` · found in review 1 · fixed in review 2: `sentryDsn: "",`',
    '- F3 · LOW – Potential: CI passes without a release when git and GIT_COMMIT are unavailable · `scripts/upload-sentry-sourcemaps.js:61-64` · found in review 1 · fixed in review 2: `throw new Error("Could not resolve a revision for the Sentry release.");`',
    '- F4 · LOW – Sentry doc example omits the scrubbing hooks and contradicts the doc\'s own claims · `docs/context/sentry.md:42-61` · found in review 1 · fixed in review 2: `beforeSend: sanitizeSentryEvent,`',
    '- F5 · LOW – No test covers the beforeSend and beforeBreadcrumb wiring · `src/app/core/monitoring/sentry-monitoring.service.spec.ts:105-127` · found in review 1 · fixed in review 2: `expect(options.beforeSend).toBe(sanitizeSentryEvent);`',
    '- F6 · LOW – Potential: Internal API failures reported twice when unhandled · `src/app/core/monitoring/sentry-error-handler.ts:17` · found in review 1 · fixed in review 2: `if (isInternalApiError(error)) {`',
  ].join('\n'),
  DISCLAIMER,
].join('\n\n')

const AREA = [
  [
    '- Review 1 · 9b0152b · 7 new · 7 open',
    '- Review 2 · 64e4068 · 2 new · 6 fixed · 3 open',
    '- Review 3 · d85fe07 · no new findings · 3 open',
  ].join('\n'),
  [
    '**Original text of fixed, ignored and parked findings**',
    '',
    '- F1: The sentryApiErrorInterceptor captures every HttpErrorResponse under the Internal API base URL, whatever the status.',
    '- F2: The dev environment file sets sentryDsn to SENTRY_DSN, the same ingest key used in production, so local runs with the flag on send events to the production…',
    '- F3: When GIT_COMMIT is unset and git rev-parse fails, getRevision returns an empty string and the --release flag is dropped, so the upload succeeds with no release.',
    '- F4: The sentry.init example in sentry.md omits beforeSend and beforeBreadcrumb and sets only three dataCollection options.',
    '- F5: The init test in sentry-monitoring.service.spec.ts checks dataCollection and absent tracing options but never asserts beforeSend or beforeBreadcrumb.',
    '- F6: An unhandled Internal API HttpErrorResponse is captured twice: once by captureApiFailure in sentryApiErrorInterceptor, then again by captureException in…',
  ].join('\n'),
].join('\n\n')

export function pr155Body(form: StateForm, signer: string, head12: string): string {
  const above = form === 'visible'
    ? `${TOP}\n\n---\n\n**Review history**\n\n${AREA}`
    : `${TOP}\n\n<details><summary>Review history</summary>\n\n${AREA}\n\n</details>`
  return withStateV2(above, {
    n: 3, c: ['9b0152b9c944', '64e4068c35af', head12], x: [], u: [],
    o: [{ commit: '64e4068c35af', ids: ['F8', 'F9'] }, { commit: '9b0152b9c944', ids: ['F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7'] }], i: 9, s: 0,
  }, signer, form)
}

export const HISTORY_PASTE = '* Review 2 · [64e4068](https://example.test/commits/64e4068) · 2 new · 6 fixed · 3 open'
export const BOT_NO_DECISION = 'Your reply only shares the review history and asks nothing, so no decision was recorded. To skip a finding, say which one, e.g. "F7 is intended because ...".'
export const OWNER_Q_TEXT = 'there was a new commit - weren’t findings fixed?\n\n* Review 3 · [d85fe07](https://example.test/commits/d85fe07) · no new findings · 3 open'
export const ANSWER_1_TEXT = 'F1 to F6 were fixed in review 2 and are no longer open. F7 and F9 still apply to this diff: getRevision still returns git\'s --short=8 output without slicing, and handleError still returns early for same-origin Internal API errors with status 0 or 400 and above, which the interceptor reports only for status 0 or 5xx. F8 is addressed here because the interceptor now calls isInternalApiUrl(req.url), so I withdraw it.'
export const WHY_3_TEXT = 'why it was saying 3 still opened?'
export const DEV_B_TEXT = 'F7 doesn’t describe a release mismatch. fill-version.js and the upload script both use git rev-parse --short=8 when GIT\\_COMMIT is unset, so an ambiguous prefix should expand the same way in both. Truncating only the upload revision could create the mismatch the finding warns about. If exactly eight characters is a requirement, both scripts need a coordinated change. F9 was fixed, the global handler now captures Internal API HttpErrorResponses with 2xx/3xx statuses, including status-200 parse failures. Expected 4xx responses remain intentionally suppressed; 5xx and status-0 failures are handled by the interceptor. Tests cover both the parse-error capture and 4xx suppression.'
export const ANSWER_2_TEXT = 'F7 and F9 still apply and F8 was withdrawn, so only F7 and F9 should be open. fill-version.js is not in this diff, so I cannot confirm it uses an unsliced git rev-parse --short=8; if it does, both paths produce the same length and F7 stands until you confirm that. F9 is recorded as ignored for expected 4xx responses, and the 2xx/3xx parse-error capture you describe is in sentry-error-handler.ts.'

export const answerWithMarker = (text: string, through: string): string => `${text}\n\n${buildAnswerMarker('summary', through)}`

const F7_QUOTE = 'F7 doesn’t describe a release mismatch.'
const F9_QUOTE = 'Expected 4xx responses remain intentionally suppressed; 5xx and status-0 failures are handled by the interceptor.'
const HOW = (id: string): string => `An open finding closes when a later review confirms a fix, or when you reply with one plain sentence such as "${id} is intended because …".`

const rowsOf = (h: ReplayHarness) => parseCompactBody(h.body()).findings
const statuses = (h: ReplayHarness): Record<string, string> => Object.fromEntries(rowsOf(h).map(f => [f.id, f.status]))

export function replayScenarios(h: ReplayHarness): void {
  describe('PR 155 replies replayed', () => {
    it('the fixture is a signed compact summary with F1-F6 fixed and F7-F9 open', () => {
      h.seed('OWNER_Q')
      expect(h.signed()).toBe(true)
      expect(statuses(h)).toEqual({ F1: 'fixed', F2: 'fixed', F3: 'fixed', F4: 'fixed', F5: 'fixed', F6: 'fixed', F7: 'open', F8: 'open', F9: 'open' })
      expect(rowsOf(h).find(f => f.id === 'F9')!.title).toBe('Unhandled Internal API non-5xx errors never reported')
    })

    it('R1: an answer that withdraws F8 loses that sentence and gets the real state', async () => {
      h.seed('OWNER_Q')
      h.reply(ANSWER_1_TEXT, [])
      await h.run()
      const [a] = h.newAnswers()
      expect(h.newAnswers()).toHaveLength(1)
      expect(a).not.toMatch(/withdr/i)
      expect(a).toContain('F1 to F6 were fixed in review 2 and are no longer open.')
      expect(a).toContain('F7 and F9 still apply to this diff:')
      expect(a).toContain(`F8 is still open. ${HOW('F8')}`)
      expect(h.record().inline.compact.reply_guard).toMatchObject({ stripped: [{ ids: ['F8'], claim: 'withdrawn', action: true }], state_ids: ['F8'], outcome: [] })
      expect(h.record().inline.summary).toBe('not_written')
      expect(h.record().inline.compact.decisions).toEqual([])
      expect(statuses(h)).toMatchObject({ F1: 'fixed', F6: 'fixed', F7: 'open', F8: 'open', F9: 'open' })
      const system = h.replySystems()[0]
      expect(system).toContain('This replaces "that you withdraw the finding"')
      expect(system).toContain('- Assessment:')
    })

    it('R2: the semicolon sentence is one F9 ignore and the withdraw claim goes', async () => {
      h.seed('DEV_B')
      const before = parseCompactHistory(h.body())
      h.reply(ANSWER_2_TEXT, [{ id: 'F9', quote: F9_QUOTE, on: 'DEV_B' }])
      await h.run()
      expect(h.record().inline.compact.decisions).toEqual([{ id: 'F9', action: 'ignore', comment_id: h.commentId('DEV_B'), matched_by: 'id', accepted: true, reason: 'ok', quote_sentences: 2 }])
      const [a] = h.newAnswers()
      expect(a.startsWith('Marked F9 as ignored.')).toBe(true)
      expect(a).not.toContain('withdrawn')
      expect(a).toContain('F9 is recorded as ignored for expected 4xx responses')
      expect(a).toContain(`F7 and F8 are still open. ${HOW('F7')}`)
      expect(a).toContain('Wrong finding, or changed your mind? Reply and say "F9 still applies".')
      expect(a).toContain(`ignored by ${DEV_B} · comment ${h.commentId('DEV_B')} · "${F9_QUOTE}"*`)
      expect(a.match(/\*Recorded: /g)).toHaveLength(1)
      expect(h.record().inline.compact.refreshed).toBe(true)
      expect(statuses(h)).toMatchObject({ F7: 'open', F8: 'open', F9: 'ignored' })
      expect(rowsOf(h).find(f => f.id === 'F9')!.reason).toBe(F9_QUOTE)
      expect(parseCompactHistory(h.body())).toEqual(before)
    })

    it('R3: a reasoned rebuttal is an F7 ignore and each person gets a paragraph', async () => {
      h.seed('DEV_B')
      h.reply(`${DEV_A}: F8 is still listed because its fix is in the interceptor, another file, which the fixed check does not count.\n\n${DEV_B}: noted.`, [
        { id: 'F7', quote: F7_QUOTE, on: 'DEV_B' },
        { id: 'F9', quote: F9_QUOTE, on: 'DEV_B' },
      ])
      await h.run()
      expect(h.record().inline.compact.decisions.map((d: { id: string; reason: string }) => [d.id, d.reason])).toEqual([['F7', 'ok'], ['F9', 'ok']])
      const [a] = h.newAnswers()
      expect(a.startsWith('Marked F7 and F9 as ignored.')).toBe(true)
      expect(a).toContain('Reply and say "F7 still applies" or "F9 still applies".')
      expect(a.match(/\*Recorded: /g)).toHaveLength(2)
      expect(h.record().inline.compact.reply_guard).toBeUndefined()
      expect(statuses(h)).toMatchObject({ F7: 'ignored', F8: 'open', F9: 'ignored' })
      const system = h.replySystems()[0]
      expect(system).toContain('- Rebuttal:')
      expect(system).toContain('- Several people:')
    })

    it('R4: a rejected decision is answered with the outcome line, never with a claim that it was recorded', async () => {
      h.seed('DEV_B')
      h.reply('F7 is recorded as ignored because both scripts share the same revision.', [
        { id: 'F7', quote: 'If exactly eight characters is a requirement, both scripts need a coordinated change.', on: 'DEV_B' },
      ])
      await h.run()
      expect(h.record().inline.compact.decisions[0]).toMatchObject({ id: 'F7', accepted: false, reason: 'd4' })
      const [a] = h.newAnswers()
      expect(a.split('\n\n*Answer on summary')[0]).toBe(`No decision was recorded for F7; it is still open.\n\n${HOW('F7')}`)
      expect(a).not.toContain('recorded as ignored')
      expect(h.record().inline.compact.reply_guard).toMatchObject({ outcome: ['F7'], stripped: [{ ids: ['F7'], claim: 'ignored' }] })
      expect(h.record().inline.summary).toBe('not_written')
      expect(statuses(h).F7).toBe('open')
    })
  })
}
