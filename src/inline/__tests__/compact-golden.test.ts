import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createHash } from 'crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'

const cfg = vi.hoisted(() => ({
  llmProvider: 'anthropic',
  vcsProvider: 'bitbucket',
  llmApiKey: 'k',
  agentIdentity: 'review-bot',
  anthropic: { model: 'claude-sonnet-5-5', maxRetries: 1, maxInputTokens: 250000, maxTokens: 64000, extraPassMaxTokens: 0 },
  judge: { model: 'claude-haiku-5-5', maxRetries: 1, effort: '', policy: { keepMinor: true, keepUnverified: true }, fileContext: false, suggestedFixes: false },
  breadth: { enabled: false, model: '', effort: '', minFiles: 1, minUntouched: 0, benchmarkDeadlineSeconds: 840, judgeReserveSeconds: 270, passDeadline: false },
  lenses: { enabled: false, list: 'rel', model: '', recommend: false, sections: '', everyReview: true },
  reply: { maxComments: 5, maxFindingReplies: 5, model: 'claude-haiku-5-5', skipDirectedElsewhere: false } as Record<string, unknown>,
  review: {
    inlineReviews: true, inlineLowThreads: false, inlineAgentAccountId: '', inlineHide: [] as string[], inlineView: 'compact',
    maxFindings: 0, splitCheck: false, todoScan: false, effort: '', enableNitpicks: false, secondLook: false, lineNumbers: false, promptCache: false,
    targetMergeCheck: false, bundledReview: false, maxBundles: 8, cachedPassEffort: '',
  } as Record<string, unknown>,
  context: { maxFiles: 20, maxFileLines: 500 },
  skipSourceBranches: [] as string[], skipTargetBranches: [] as string[], onlyTargetBranches: [] as string[],
  trigger: { event: '', commentAuthor: '', ignoreCommentAuthors: [] as string[] },
  diffExcludePatterns: [] as string[],
  thresholds: { minChangedFiles: 0, maxChangedFiles: 200, minChangedLines: 0, maxChangedLines: 3000 },
  bitbucket: { workspace: 'test', baseUrl: '', username: 'bot', token: 'x' },
  azure: { org: '' },
  usageRecordFile: '',
}))
vi.mock('../../config.js', () => ({ config: cfg, modelContextWindow: () => 1_000_000 }))
vi.mock('../../prompt/loader.js', () => ({ loadPrompt: vi.fn() }))
vi.mock('../../context/fetcher.js', () => ({ fetchContext: vi.fn() }))
vi.mock('../../review/usage.js', async importOriginal => ({ ...(await importOriginal() as object), logUsageRecord: vi.fn(), getBuildCommit: () => 'compact-golden-build', getAgentVersion: () => '0.0.67' }))
const real = await vi.importActual<typeof import('../../review/usage.js')>('../../review/usage.js')
const completeStructured = vi.fn()
const complete = vi.fn()
vi.mock('../../llm/provider.js', () => ({ createProvider: vi.fn(() => ({ complete, completeStructured })) }))

import { review } from '../../review/index.js'
import { ContentFilterError } from '../../llm/shared.js'
import { loadPrompt } from '../../prompt/loader.js'
import { fetchContext } from '../../context/fetcher.js'
import { getAgentVersion, getBuildCommit } from '../../review/usage.js'
import { renderReview, buildReviewFooter, type ReviewObject } from '../../review/formatter.js'
import { COMPACT_HEADER } from '../compact-rows.js'
import { makeFake, httpErr, ME, HEAD, type Fake } from './fake-bitbucket.js'

// Recorded once on main 66059fe with RECORD_COMPACT_GOLDEN=1, before the Azure compact change, and compared read-only after that; it must never be re-recorded.
const DIR = new URL('./__fixtures__/compact-golden-66059fe/', import.meta.url)
const HEAD_B = 'b'.repeat(12) + '0'.repeat(28)

const bulk = (path: string, n: number): string => [
  `diff --git a/${path} b/${path}`, 'new file mode 100644', 'index 0000000..1111111', '--- /dev/null', `+++ b/${path}`, `@@ -0,0 +1,${n} @@`,
  ...Array.from({ length: n }, (_, i) => `+export const ${path.replace(/\W/g, '_')}_${i} = ${i}`), '',
].join('\n')
const PATHS = ['src/one.ts', 'src/two.ts', 'src/three.ts']
const DIFF = PATHS.map(p => bulk(p, 40)).join('')
const FILES = PATHS.map(path => ({ path, status: 'added' }))
const FIX_LINE = 'const pool = createPool({ max: 5 })'
const delta = (path: string, line: number, added: string): string => ['diff --git a/' + path + ' b/' + path, 'index 1111111..2222222 100644', '--- a/' + path, '+++ b/' + path, `@@ -${line},1 +${line},1 @@`, '-old', `+${added}`, ''].join('\n')

type F = ReviewObject['findings'][number]
const POOL: F = { severity: 'HIGH', title: 'Pool leaks connections', file: 'src/one.ts', lines: '5', body: 'Connections are never released.' }
const NULLS: F = { severity: 'MEDIUM', title: 'Missing null check on user', file: 'src/two.ts', lines: '10', body: 'The user can be null here.' }
const TIMEOUT: F = { severity: 'LOW', title: 'Timeout is a magic number', file: 'src/two.ts', lines: '20', body: '30000 is repeated in two places.' }
const RACE: F = { severity: 'HIGH', title: 'Race in token refresh', file: 'src/three.ts', lines: '15', body: 'Two refreshes can interleave.' }

const plain = { input_tokens: 1000, output_tokens: 500 }
const object = (findings: F[]): ReviewObject => ({ summary: 'A change.', findings, behavioral_diff: [], production_risk: [], unresolved_questions: [], delta_stats: { resolved: 0, still_open: 1, new_findings: findings.length } })

let found: F[] = []
let claims: Array<{ id: string; status: 'fixed' | 'still_open'; evidence: string; evidence_file?: string }> = []
let failReview: Error | undefined
let decisions: Array<{ id: string; action: 'ignore' | 'reopen'; quote: string }> = []
let answerText = 'Understood.'

function respond(): void {
  completeStructured.mockImplementation(async (_system: string, user: unknown, schema: any) => {
    const props = schema?.properties ?? {}
    const confirmations = () => ({ fixed_confirmations: props.fixed_confirmations.items.properties.id.enum.map((id: string) => ({ id, verdict: 'confirmed', evidence: 'e' })) })
    if (props.fixed_confirmations && !props.decisions && !props.summary) return { object: confirmations(), usage: plain }
    if (props.decisions?.items?.properties?.reason_category) {
      return {
        object: {
          decisions: [...String(user).matchAll(/\[(c\d+)\]/g)].map(m => ({ candidate_id: m[1], reason_category: 'validated', evidence: 'src/one.ts:5', note: 'ok', score: 8 })),
          summary: 'A judged summary long enough.', behavioral_diff: [], production_risk: [], unresolved_questions: [], merge_confidence: 70,
          ...(props.fixed_confirmations ? confirmations() : {}),
        },
        usage: plain,
      }
    }
    if (props.through) {
      const pending: string[] = props.through.enum
      const through = pending[pending.length - 1]
      return { object: { through, text: answerText, decisions: decisions.map(d => ({ id: d.id, action: d.action, comment_id: through, quote: d.quote, matched_by: 'id' })) }, usage: plain }
    }
    if (props.summary) {
      if (failReview) throw failReview
      return { object: { ...object(found), ...(props.prior_status ? { prior_status: claims } : {}) }, usage: plain }
    }
    if ('findings' in props) return { object: { findings: [] }, usage: plain }
    throw new Error('unexpected model call')
  })
  complete.mockResolvedValue({ text: 'ok', usage: plain })
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16)
const visible = (_k: string, v: unknown) => (v === undefined ? '<undefined>' : typeof AbortSignal !== 'undefined' && v instanceof AbortSignal ? '<AbortSignal>' : typeof v === 'function' ? '<function>' : v)
const callsFrom = (from: number) => completeStructured.mock.calls.slice(from).map(([system, user, schema, opts]) => ({
  system: sha(system), user: sha(typeof user === 'string' ? user : JSON.stringify(user)), schema: sha(JSON.stringify(schema)), opts: JSON.parse(JSON.stringify(opts, visible)),
}))
const scrub = (s: string) => [getBuildCommit(), real.getBuildCommit()].reduce((a, c) => a.split(c).join('<commit>'), s).split(getAgentVersion()).join('<version>').split(real.getAgentVersion()).join('<version>')

const logSpy = vi.spyOn(console, 'log')
const warnSpy = vi.spyOn(console, 'warn')

let fake: Fake
const steps: unknown[] = []

async function run(opts: { force?: 'off' | 'clean' | 're-review'; dryRun?: boolean } = {}): Promise<void> {
  const from = completeStructured.mock.calls.length
  const log0 = logSpy.mock.calls.length
  const out = await review(fake.adapter, '7', opts.dryRun ?? false, undefined, opts.force ?? 'off', false, 'repo') as unknown as Record<string, unknown>
  const { timestamp: _t, duration_ms: _d, agent_version: _v, agent_commit: _c, result_url: _r, ...record } = out
  // The frozen fixture predates summary_url, which is recorded on every compact run.
  delete (record as { inline?: { compact?: { summary_url?: string } } }).inline?.compact?.summary_url
  const dry = opts.dryRun ? logSpy.mock.calls.slice(log0).map(c => c.join(' ')).join('\n').replace(/,\n\s*"summary_url": "[^"]*"/g, '') : undefined
  steps.push(JSON.parse(scrub(JSON.stringify({ calls: callsFrom(from), record, ...(dry !== undefined ? { dry } : {}) }))))
}

const snapshot = () => JSON.parse(scrub(JSON.stringify({
  steps,
  comments: fake.comments.map(c => ({ id: c.id, parentId: c.parentId ?? null, inline: c.inline ?? null, resolved: !!c.resolved, authorIds: c.authorIds, body: c.body })),
  edits: fake.editBodies, calls: fake.calls,
})))

const summaryId = (): number => fake.comments.find(c => !c.parentId && !c.inline && c.body.startsWith(COMPACT_HEADER))!.id
const ask = (body: string): number => fake.add({ parentId: summaryId(), body, authorIds: ['dev'] })
const mention = (text: string): number => ask(`@review-bot ${text}`)
const push = (head: string): void => { fake.hooks.head = head }
const first = async (): Promise<void> => { found = [POOL, NULLS, TIMEOUT]; await run() }

const SCENARIOS: Record<string, () => Promise<void>> = {
  'first-review': first,
  dedup: async () => { await first(); await run() },
  'clean-pr': async () => { found = []; await run() },
  'fixed-push': async () => {
    await first()
    push(HEAD_B)
    fake.hooks.commitDiff = () => delta('src/one.ts', 5, FIX_LINE)
    found = [RACE]
    claims = [{ id: 'F1', status: 'fixed', evidence: FIX_LINE }, { id: 'F2', status: 'still_open', evidence: '' }]
    await run()
  },
  'fixed-push-cross-file': async () => {
    cfg.review.compactCrossFileFixes = true
    await first()
    push(HEAD_B)
    fake.hooks.commitDiff = () => delta('src/three.ts', 15, FIX_LINE)
    found = [RACE]
    claims = [{ id: 'F1', status: 'fixed', evidence: FIX_LINE, evidence_file: 'src/three.ts' }, { id: 'F2', status: 'still_open', evidence: '', evidence_file: '' }]
    await run()
  },
  'merge-only-push': async () => {
    await first()
    push(HEAD_B)
    fake.hooks.commitDiff = () => ''
    await run()
  },
  'mention-ignore': async () => {
    await first()
    mention('F3 stays, by design.')
    decisions = [{ id: 'F3', action: 'ignore', quote: 'F3 stays, by design.' }]
    await run()
    await run()
  },
  'mention-question': async () => {
    await first()
    mention('why is F1 rated HIGH?')
    answerText = 'Because it leaks.'
    await run()
  },
  'undo-reopen': async () => {
    await first()
    mention('F3 stays, by design.')
    decisions = [{ id: 'F3', action: 'ignore', quote: 'F3 stays, by design.' }]
    await run()
    mention('F3 still applies.')
    decisions = [{ id: 'F3', action: 'reopen', quote: 'F3 still applies.' }]
    await run()
  },
  'reply-without-mention': async () => { await first(); ask('I will think about it'); await run() },
  'reply-mode-on': async () => {
    cfg.reply.mode = 'on'
    await first()
    ask('plain reply, no mention')
    await run()
  },
  'reply-mode-off': async () => {
    cfg.reply.mode = 'off'
    await first()
    mention('anyone there?')
    await run()
  },
  'mode-switch-off': async () => {
    await first()
    cfg.reply.mode = 'off'
    await run()
    await run()
  },
  'force-re-review': async () => { await first(); await run({ force: 're-review' }) },
  'force-clean': async () => { await first(); await run({ force: 'clean' }) },
  'dry-run': async () => { await first(); mention('F3 stays.'); await run({ dryRun: true }) },
  notice: async () => {
    failReview = new ContentFilterError({ signal: 'native_refusal', nativeFinishReason: 'refusal', usage: { input_tokens: 4000, output_tokens: 0, cost_usd: 0.004 } })
    await run()
    failReview = undefined
    push(HEAD_B)
    found = [POOL]
    await run()
  },
  'summary-recreated': async () => {
    await first()
    mention('F3 stays, by design.')
    decisions = [{ id: 'F3', action: 'ignore', quote: 'F3 stays, by design.' }]
    await run()
    push(HEAD_B)
    fake.hooks.commitDiff = () => delta('src/three.ts', 15, 'x')
    found = []
    const old = summaryId()
    fake.hooks.failEdit = () => {
      const at = fake.comments.findIndex(c => c.id === old)
      if (at < 0) return undefined
      fake.comments.splice(at, 1)
      return httpErr(404)
    }
    await run()
    fake.hooks.failEdit = undefined
    mention('F2 stays, by design.')
    decisions = [{ id: 'F2', action: 'ignore', quote: 'F2 stays, by design.' }]
    await run()
  },
  'head-moved-before-refresh': async () => {
    await first()
    mention('F3 stays, by design.')
    decisions = [{ id: 'F3', action: 'ignore', quote: 'F3 stays, by design.' }]
    fake.hooks.onCreate = () => push(HEAD_B)
    await run()
  },
  'legacy-pr': async () => {
    const legacy = renderReview(object([POOL])) + buildReviewFooter('review-bot', 'claude-sonnet-5-5', 'default', 1, HEAD.slice(0, 12), 'abc1234')
    fake.add({ body: legacy, authorIds: [ME] })
    found = [NULLS]
    await run()
  },
  'identity-mismatch': async () => {
    fake.hooks.identity = { ids: [ME], names: ['review-bot'] }
    cfg.review.inlineAgentAccountId = 'someone-else'
    await run()
  },
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-01T00:00:00Z') })
  vi.stubEnv('JOB_NAME', '')
  vi.stubEnv('BUILD_NUMBER', '')
  vi.stubEnv('BUILD_URL', '')
  vi.clearAllMocks()
  completeStructured.mockReset()
  complete.mockReset()
  respond()
  found = []
  claims = []
  failReview = undefined
  decisions = []
  answerText = 'Understood.'
  steps.length = 0
  fake = makeFake()
  fake.hooks.diff = DIFF
  fake.hooks.files = FILES
  fake.hooks.commitDiff = () => delta('src/one.ts', 5, FIX_LINE)
  delete cfg.reply.mode
  Object.assign(cfg.review, { inlineReviews: true, inlineLowThreads: false, inlineAgentAccountId: '', inlineHide: [], inlineView: 'compact', promptCache: false, secondLook: false, bundledReview: false, effort: '', todoScan: false, compactCrossFileFixes: false })
  Object.assign(cfg.reply, { maxComments: 5, maxFindingReplies: 5 })
  Object.assign(cfg.judge, { model: 'claude-haiku-5-5', suggestedFixes: false })
  Object.assign(cfg.lenses, { enabled: false, list: 'rel', sections: '', everyReview: true })
  vi.mocked(loadPrompt).mockResolvedValue({ content: 'System prompt here', source: 'repo' } as never)
  vi.mocked(fetchContext).mockResolvedValue([])
  logSpy.mockImplementation(() => {})
  warnSpy.mockImplementation(() => {})
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); delete cfg.reply.mode })

const recording = process.env.RECORD_COMPACT_GOLDEN === '1'

describe('compact-inline golden at 66059fe (Bitbucket)', () => {
  for (const [name, scenario] of Object.entries(SCENARIOS)) {
    it(name, async () => {
      await scenario()
      const actual = snapshot()
      const file = new URL(`${name}.json`, DIR)
      if (recording) {
        mkdirSync(DIR, { recursive: true })
        writeFileSync(file, JSON.stringify(actual, null, 2) + '\n')
      }
      expect(existsSync(file), `fixture ${name}.json is missing`).toBe(true)
      expect(actual).toEqual(JSON.parse(readFileSync(file, 'utf-8')))
    })
  }
})
