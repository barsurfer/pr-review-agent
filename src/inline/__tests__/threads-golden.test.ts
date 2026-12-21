import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createHash } from 'crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'

const cfg = vi.hoisted(() => ({
  llmProvider: 'anthropic',
  vcsProvider: 'bitbucket',
  llmApiKey: 'k',
  agentIdentity: 'review-bot',
  anthropic: { model: 'claude-sonnet-5-5', maxRetries: 1, maxInputTokens: 250000, maxTokens: 64000, extraPassMaxTokens: 0 },
  judge: { model: 'claude-haiku-5-5', maxRetries: 1, effort: '', policy: { keepMinor: true, keepUnverified: true }, fileContext: false },
  breadth: { enabled: false, model: '', effort: '', minFiles: 1, minUntouched: 0, benchmarkDeadlineSeconds: 840, judgeReserveSeconds: 270, passDeadline: false },
  lenses: { enabled: false, list: 'rel', model: '', recommend: false, sections: '', everyReview: true },
  reply: { maxComments: 5, maxFindingReplies: 5, model: 'claude-haiku-5-5', skipDirectedElsewhere: false },
  review: {
    inlineReviews: true, inlineLowThreads: false, inlineAgentAccountId: '', inlineHide: [] as string[],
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
vi.mock('../../review/usage.js', async importOriginal => ({ ...(await importOriginal() as object), logUsageRecord: vi.fn(), getBuildCommit: () => 'aae0efb-dirty', getAgentVersion: () => '0.0.66' }))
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
import { SUMMARY_HEADER } from '../markers.js'
import { makeFake, ME, HEAD, type Fake } from './fake-bitbucket.js'
import { useLegacyFindingFormat } from '../../render/finding-renderer.js'
useLegacyFindingFormat()

// Build commit and version are pinned to the recording-time values because the state-line sig hashes text containing them.
// Recorded once at aae0efb with RECORD_THREADS_GOLDEN=1 and compared read-only after that; it must never be re-recorded.
const DIR = new URL('./__fixtures__/threads-golden-aae0efb/', import.meta.url)
const HEAD_B = 'b'.repeat(12) + '0'.repeat(28)

const bulk = (path: string, n: number): string => [
  `diff --git a/${path} b/${path}`, 'new file mode 100644', 'index 0000000..1111111', '--- /dev/null', `+++ b/${path}`, `@@ -0,0 +1,${n} @@`,
  ...Array.from({ length: n }, (_, i) => `+export const ${path.replace(/\W/g, '_')}_${i} = ${i}`), '',
].join('\n')
const PATHS = ['src/one.ts', 'src/two.ts', 'src/three.ts']
const DIFF = PATHS.map(p => bulk(p, 40)).join('')
const DELTA = ['diff --git a/src/one.ts b/src/one.ts', 'index 1111111..2222222 100644', '--- a/src/one.ts', '+++ b/src/one.ts', '@@ -30,1 +30,1 @@', '-x', '+y', ''].join('\n')
const FILES = PATHS.map(path => ({ path, status: 'added' }))

type F = ReviewObject['findings'][number]
const POOL: F = { severity: 'HIGH', title: 'Pool leaks connections', file: 'src/one.ts', lines: '5', body: 'Connections are never released.' }
const NULLS: F = { severity: 'MEDIUM', title: 'Missing null check on user', file: 'src/two.ts', lines: '10', body: 'The user can be null here.' }
const RACE: F = { severity: 'HIGH', title: 'Race in token refresh', file: 'src/three.ts', lines: '15', body: 'Two refreshes can interleave.' }
const STYLE: F = { severity: 'LOW', title: 'Inconsistent naming', file: 'src/two.ts', lines: '20', body: 'Mixed naming styles.' }
const SLOP = { severity: 'LOW', title: 'Restating comment: the comment repeats the next line', file: 'src/one.ts', lines: '2', body: 'Delete it.' }

const plain = { input_tokens: 1000, output_tokens: 500 }
const object = (findings: F[]): ReviewObject => ({ summary: 'A change.', findings, behavioral_diff: [], production_risk: [], unresolved_questions: [], delta_stats: { resolved: 0, still_open: 0, new_findings: findings.length } })

let found: F[] = []
let failReview: Error | undefined
let failBundle = 0
let reviewCalls = 0

function respond(): void {
  completeStructured.mockImplementation(async (system: string, user: unknown, schema: any) => {
    const props = schema?.properties ?? {}
    if (props.decisions?.items?.properties?.verdict) {
      const n = String(user).match(/- \[s\d+\]/g)?.length ?? 0
      return { object: { decisions: Array.from({ length: n }, (_, i) => ({ candidate_id: `s${i}`, verdict: 'validated', evidence: 'e', score: 8 })) }, usage: plain }
    }
    if (props.decisions) {
      const ids = [...String(user).matchAll(/\[(c\d+)\]/g)].map(m => m[1])
      return {
        object: {
          decisions: ids.map(id => ({ candidate_id: id, reason_category: 'validated', evidence: 'src/one.ts:5', note: 'ok', score: 8 })),
          summary: 'A judged summary long enough.', behavioral_diff: [], production_risk: [], unresolved_questions: [], merge_confidence: 70,
        },
        usage: plain,
      }
    }
    if (props.answers) {
      const targets: string[] = props.answers.items.properties.id.enum
      const pending: string[] = props.answers.items.properties.through.enum
      return { object: { answers: targets.map((id, i) => ({ id, through: pending[Math.min(i, pending.length - 1)], text: 'Because it leaks.' })) }, usage: plain }
    }
    if (props.through) return { object: { through: props.through.enum[props.through.enum.length - 1], text: 'It is rated that way because of the retry path.' }, usage: plain }
    if (props.summary) {
      reviewCalls++
      if (failReview && (failBundle === 0 || reviewCalls === failBundle)) throw failReview
      return { object: object(found), usage: plain }
    }
    if ('findings' in props) return { object: { findings: system.includes('## SLOP LENS') ? [SLOP] : [] }, usage: plain }
    throw new Error('unexpected model call')
  })
  complete.mockResolvedValue({ text: 'ok', usage: plain })
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16)
const visible = (_k: string, v: unknown) => (v === undefined ? '<undefined>' : typeof AbortSignal !== 'undefined' && v instanceof AbortSignal ? '<AbortSignal>' : typeof v === 'function' ? '<function>' : v)
const callsFrom = (from: number) => completeStructured.mock.calls.slice(from).map(([system, user, schema, opts]) => ({
  system: sha(system), user: sha(typeof user === 'string' ? user : JSON.stringify(user)), schema: sha(JSON.stringify(schema)), opts: JSON.parse(JSON.stringify(opts, visible)),
}))
// The usage record is built inside usage.ts, past the mock, so the real HEAD-dependent values need scrubbing too.
const scrub = (s: string) => [getBuildCommit(), real.getBuildCommit()].reduce((a, c) => a.split(c).join('<commit>'), s).split(getAgentVersion()).join('<version>').split(real.getAgentVersion()).join('<version>')

const logSpy = vi.spyOn(console, 'log')
const warnSpy = vi.spyOn(console, 'warn')

let fake: Fake
let step = 0
let view: string | undefined
const steps: unknown[] = []

interface RunOpts { force?: 'off' | 'clean' | 're-review'; dryRun?: boolean }
async function run(opts: RunOpts = {}): Promise<void> {
  // The first run of a PR always ran with the setting unset, so a later setting never decides a PR's first view.
  if (step === 0 || view === undefined) delete cfg.review.inlineView
  else cfg.review.inlineView = view
  step++
  const from = completeStructured.mock.calls.length
  const log0 = logSpy.mock.calls.length
  const out = await review(fake.adapter, '7', opts.dryRun ?? false, undefined, opts.force ?? 'off', false, 'repo') as unknown as Record<string, unknown>
  const { timestamp: _t, duration_ms: _d, agent_version: _v, agent_commit: _c, result_url: _r, ...record } = out
  const dry = opts.dryRun ? logSpy.mock.calls.slice(log0).map(c => c.join(' ')).join('\n') : undefined
  steps.push(JSON.parse(scrub(JSON.stringify({ calls: callsFrom(from), record, ...(dry !== undefined ? { dry } : {}) }))))
}

const snapshot = () => JSON.parse(scrub(JSON.stringify({
  steps,
  comments: fake.comments.map(c => ({ id: c.id, parentId: c.parentId ?? null, inline: c.inline ?? null, resolved: !!c.resolved, authorIds: c.authorIds, body: c.body })),
  edits: fake.editBodies, calls: fake.calls,
})))

const summaryId = (): number => fake.comments.find(c => !c.parentId && !c.inline && c.body.startsWith(SUMMARY_HEADER))!.id
const rootId = (title: string): number => fake.comments.find(c => c.inline && c.body.includes(title))!.id
const ask = (parentId: number, body: string): number => fake.add({ parentId, body, authorIds: ['dev'] })
const push = (head: string): void => { fake.hooks.head = head }

const SCENARIOS: Record<string, () => Promise<void>> = {
  'first-review': async () => { found = [POOL, NULLS, STYLE]; await run() },
  'push-open-resolved-summary-only': async () => {
    found = [POOL, NULLS, STYLE]
    await run()
    fake.comments.find(c => c.inline && c.body.includes('Missing null check'))!.resolved = true
    push(HEAD_B)
    found = [POOL, RACE, STYLE]
    await run()
  },
  'finding-reply': async () => {
    found = [POOL, NULLS]
    await run()
    ask(rootId('Pool leaks'), 'Why is this a problem?')
    await run()
  },
  'summary-replies-to-budget': async () => {
    found = [POOL, NULLS]
    await run()
    for (let i = 0; i < 3; i++) {
      ask(summaryId(), `@review-bot why is this rated this way (${i})?`)
      await run()
    }
  },
  dedup: async () => { found = [POOL, NULLS]; await run(); await run() },
  'force-re-review': async () => { found = [POOL, NULLS]; await run(); await run({ force: 're-review' }) },
  'force-clean': async () => { found = [POOL, NULLS]; await run(); await run({ force: 'clean' }) },
  notice: async () => {
    failReview = new ContentFilterError({ signal: 'native_refusal', nativeFinishReason: 'refusal', usage: { input_tokens: 4000, output_tokens: 0, cost_usd: 0.004 } })
    await run()
    failReview = undefined
    push(HEAD_B)
    found = [POOL]
    await run()
  },
  'dry-run': async () => { found = [POOL, NULLS, STYLE]; await run({ dryRun: true }) },
  'hide-model-confidence': async () => {
    cfg.review.inlineHide = ['model', 'confidence']
    found = [POOL, NULLS]
    await run()
    push(HEAD_B)
    await run()
  },
  'legacy-pr': async () => {
    const legacy = renderReview(object([POOL])) + buildReviewFooter('review-bot', 'claude-sonnet-5-5', 'default', 1, HEAD.slice(0, 12), 'abc1234')
    fake.add({ body: legacy, authorIds: [ME] })
    found = [NULLS]
    await run()
  },
  'bundled-declined-bundle': async () => {
    cfg.review.bundledReview = true
    cfg.anthropic.maxInputTokens = 2600
    fake.hooks.diff = PATHS.map(p => bulk(p, 120)).join('')
    failReview = new ContentFilterError({ signal: 'native_refusal', nativeFinishReason: 'refusal', usage: { input_tokens: 100, output_tokens: 0, cost_usd: 0.001 } })
    failBundle = 2
    found = [POOL, NULLS]
    await run()
  },
  'slop-section': async () => {
    Object.assign(cfg.lenses, { enabled: true, list: 'slop' })
    found = [POOL]
    await run()
    push(HEAD_B)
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
  failReview = undefined
  failBundle = 0
  reviewCalls = 0
  step = 0
  steps.length = 0
  fake = makeFake()
  fake.hooks.diff = DIFF
  fake.hooks.files = FILES
  fake.hooks.commitDiff = () => DELTA
  delete cfg.review.inlineView
  Object.assign(cfg.review, { inlineReviews: true, inlineLowThreads: false, inlineAgentAccountId: '', inlineHide: [], promptCache: false, secondLook: false, bundledReview: false, effort: '', todoScan: false })
  Object.assign(cfg.reply, { maxComments: 5, maxFindingReplies: 5 })
  cfg.anthropic.maxInputTokens = 250000
  Object.assign(cfg.lenses, { enabled: false, list: 'rel', sections: '', everyReview: true })
  vi.mocked(loadPrompt).mockResolvedValue({ content: 'System prompt here', source: 'repo' } as never)
  vi.mocked(fetchContext).mockResolvedValue([])
  logSpy.mockImplementation(() => {})
  warnSpy.mockImplementation(() => {})
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs() })

const recording = process.env.RECORD_THREADS_GOLDEN === '1'

// Replayed with the setting unset, threads and compact; a PR that already has a threads summary stays threads whatever the setting.
describe.each([undefined, 'threads', 'compact'])('threads-inline golden at aae0efb (INLINE_VIEW=%s)', value => {
  for (const [name, scenario] of Object.entries(SCENARIOS)) {
    it(name, async () => {
      view = value
      await scenario()
      const actual = snapshot()
      const file = new URL(`${name}.json`, DIR)
      if (recording && value === undefined) {
        mkdirSync(DIR, { recursive: true })
        writeFileSync(file, JSON.stringify(actual, null, 2) + '\n')
      }
      expect(existsSync(file), `fixture ${name}.json is missing`).toBe(true)
      expect(actual).toEqual(JSON.parse(readFileSync(file, 'utf-8')))
    })
  }
})

// With the setting spelled out as today's per-view value, only the reply_mode key may differ; compact is left out because its unset default is mention.
describe.each([undefined, 'threads'])('threads-inline golden with REPLY_MODE=on (INLINE_VIEW=%s)', value => {
  afterEach(() => { delete (cfg.reply as Record<string, unknown>).mode })
  for (const [name, scenario] of Object.entries(SCENARIOS)) {
    it(name, async () => {
      view = value
      ;(cfg.reply as Record<string, unknown>).mode = 'on'
      await scenario()
      const actual = snapshot()
      for (const s of actual.steps) {
        expect(s.record.reply_mode).toBe('on')
        delete s.record.reply_mode
        if (s.dry) s.dry = s.dry.replace(/\n\s*"reply_mode": "on",/, '')
      }
      expect(actual).toEqual(JSON.parse(readFileSync(new URL(`${name}.json`, DIR), 'utf-8')))
    })
  }
})
