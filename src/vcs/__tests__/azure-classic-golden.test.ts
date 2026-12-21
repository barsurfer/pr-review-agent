import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createHash } from 'crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'

const cfg = vi.hoisted(() => ({
  llmProvider: 'anthropic',
  vcsProvider: 'azure',
  llmApiKey: 'k',
  agentIdentity: 'review-bot',
  anthropic: { model: 'claude-sonnet-5-5', maxRetries: 1, maxInputTokens: 250000, maxTokens: 64000, extraPassMaxTokens: 0 },
  judge: { model: 'claude-haiku-5-5', maxRetries: 1, effort: '', policy: { keepMinor: true, keepUnverified: true }, fileContext: false, suggestedFixes: false },
  breadth: { enabled: false, model: '', effort: '', minFiles: 1, minUntouched: 0, benchmarkDeadlineSeconds: 840, judgeReserveSeconds: 270, passDeadline: false },
  lenses: { enabled: false, list: 'rel', model: '', recommend: false, sections: '', everyReview: true },
  reply: { maxComments: 5, maxFindingReplies: 5, model: 'claude-haiku-5-5', skipDirectedElsewhere: false } as Record<string, unknown>,
  review: {
    inlineReviews: false, inlineLowThreads: false, inlineAgentAccountId: '', inlineHide: [] as string[],
    maxFindings: 0, splitCheck: false, todoScan: false, effort: '', enableNitpicks: false, secondLook: false, lineNumbers: false, promptCache: false,
    targetMergeCheck: false, bundledReview: false, maxBundles: 8, cachedPassEffort: '',
  } as Record<string, unknown>,
  context: { maxFiles: 20, maxFileLines: 500 },
  skipSourceBranches: [] as string[], skipTargetBranches: [] as string[], onlyTargetBranches: [] as string[],
  trigger: { event: '', commentAuthor: '', ignoreCommentAuthors: [] as string[] },
  diffExcludePatterns: [] as string[],
  thresholds: { minChangedFiles: 0, maxChangedFiles: 200, minChangedLines: 0, maxChangedLines: 3000 },
  bitbucket: { workspace: '', baseUrl: '', username: '', token: '' },
  azure: { baseUrl: 'https://dev.azure.com', org: 'org', project: 'proj', pat: 'pat', accessToken: '' },
  usageRecordFile: '',
}))
vi.mock('../../config.js', () => ({ config: cfg, modelContextWindow: () => 1_000_000 }))
vi.mock('../../prompt/loader.js', () => ({ loadPrompt: vi.fn() }))
vi.mock('../../context/fetcher.js', () => ({ fetchContext: vi.fn() }))
vi.mock('../../review/usage.js', async importOriginal => ({ ...(await importOriginal() as object), logUsageRecord: vi.fn(), getBuildCommit: () => 'azure-golden-build', getAgentVersion: () => '0.0.67' }))
const real = await vi.importActual<typeof import('../../review/usage.js')>('../../review/usage.js')
const completeStructured = vi.fn()
const complete = vi.fn()
vi.mock('../../llm/provider.js', () => ({ createProvider: vi.fn(() => ({ complete, completeStructured })) }))
const { clientMock } = vi.hoisted(() => ({ clientMock: { get: vi.fn(), post: vi.fn(), patch: vi.fn() } }))
vi.mock('axios', () => ({ default: { create: vi.fn(() => clientMock), isAxiosError: (e: any) => Boolean(e && e.isAxiosError) } }))

import { review } from '../../review/index.js'
import { loadPrompt } from '../../prompt/loader.js'
import { fetchContext } from '../../context/fetcher.js'
import { getAgentVersion, getBuildCommit } from '../../review/usage.js'
import { buildReplyFooter, buildReviewFooter, renderReview, type ReviewObject } from '../../review/formatter.js'
import { AzureDevOpsAdapter } from '../azure.js'
import { FakeAzure, sha, BOT_ID, HUMAN_ID } from './azure-fake.js'
import { useLegacyFindingFormat } from '../../render/finding-renderer.js'
useLegacyFindingFormat()

// Recorded once on main 66059fe with RECORD_AZURE_CLASSIC_GOLDEN=1, before the Azure compact change, and compared read-only after that; it must never be re-recorded.
const DIR = new URL('./__fixtures__/azure-classic-golden-66059fe/', import.meta.url)

const lines = (tag: string): string => Array.from({ length: 40 }, (_, i) => `${tag} ${i}`).join('\n') + '\n'
const M0 = sha(1), F1 = sha(2), F2 = sha(3)

type F = ReviewObject['findings'][number]
const POOL: F = { severity: 'HIGH', title: 'Pool leaks connections', file: 'src/one.ts', lines: '5', body: 'Connections are never released.' }
const NULLS: F = { severity: 'MEDIUM', title: 'Missing null check on user', file: 'src/two.ts', lines: '10', body: 'The user can be null here.' }
const plain = { input_tokens: 1000, output_tokens: 500 }
const object = (findings: F[]): ReviewObject => ({ summary: 'A change.', findings, behavioral_diff: [], production_risk: [], unresolved_questions: [], delta_stats: { resolved: 0, still_open: 0, new_findings: findings.length } })

let found: F[] = []

function respond(): void {
  completeStructured.mockImplementation(async (_system: string, user: unknown, schema: any) => {
    const props = schema?.properties ?? {}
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
    if (props.summary) return { object: object(found), usage: plain }
    if ('findings' in props) return { object: { findings: [] }, usage: plain }
    throw new Error('unexpected model call')
  })
  complete.mockResolvedValue({ text: 'A reply text.', usage: plain })
}

const sha16 = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16)
const visible = (_k: string, v: unknown) => (v === undefined ? '<undefined>' : typeof AbortSignal !== 'undefined' && v instanceof AbortSignal ? '<AbortSignal>' : typeof v === 'function' ? '<function>' : v)
const structuredFrom = (from: number) => completeStructured.mock.calls.slice(from).map(([system, user, schema, opts]) => ({
  system: sha16(system), user: sha16(typeof user === 'string' ? user : JSON.stringify(user)), schema: sha16(JSON.stringify(schema)), opts: JSON.parse(JSON.stringify(opts, visible)),
}))
const textFrom = (from: number) => complete.mock.calls.slice(from).map(([system, user, opts]) => ({ system: sha16(String(system)), user: sha16(String(user)), opts: JSON.parse(JSON.stringify(opts, visible)) }))
const scrub = (s: string) => [getBuildCommit(), real.getBuildCommit()].reduce((a, c) => a.split(c).join('<commit>'), s).split(getAgentVersion()).join('<version>').split(real.getAgentVersion()).join('<version>')

const logSpy = vi.spyOn(console, 'log')
const warnSpy = vi.spyOn(console, 'warn')

let fake: FakeAzure
let adapter: AzureDevOpsAdapter
const steps: unknown[] = []

async function run(opts: { dryRun?: boolean } = {}): Promise<void> {
  const from = completeStructured.mock.calls.length
  const textAt = complete.mock.calls.length
  const out = await review(adapter, '7', opts.dryRun ?? false, undefined, 'off', false, 'repo') as unknown as Record<string, unknown>
  const { timestamp: _t, duration_ms: _d, agent_version: _v, agent_commit: _c, result_url: _r, ...record } = out
  steps.push(JSON.parse(scrub(JSON.stringify({ calls: structuredFrom(from), text: textFrom(textAt), record }))))
}

const snapshot = () => JSON.parse(scrub(JSON.stringify({ steps, threads: fake.threads, writes: fake.writes, rest: fake.rest })))

// Compact on a classic PR now reads the identity and the threads first; those two calls are the only allowed addition, one pair per run.
function withoutHandBackReads(snap: { rest: string[]; steps: Array<{ record: Record<string, any> }> }): { pairs: number; handedBack: number } {
  const handedBack = snap.steps.filter(s => s.record.inline?.reason === 'legacy_pr').length
  const rest: string[] = []
  let pairs = 0
  for (let i = 0; i < snap.rest.length; i++) {
    if (snap.rest[i].startsWith('GET /_apis/connectionData') && /\/threads$/.test(snap.rest[i + 1] ?? '')) { pairs++; i++; continue }
    rest.push(snap.rest[i])
  }
  snap.rest = rest
  for (const s of snap.steps) if (s.record.inline?.reason === 'legacy_pr') s.record.inline.reason = 'unsupported_vcs'
  return { pairs, handedBack }
}

const setFlag = (on: boolean, view?: string): void => {
  cfg.review.inlineReviews = on
  if (view === undefined) delete cfg.review.inlineView
  else cfg.review.inlineView = view
}
const push = (): void => { fake.pr.lastMergeSourceCommit = F2 }
const humanReply = (thread: number, text: string): void => { fake.addComment(thread, text) }
const firstClassic = async (): Promise<void> => { found = [POOL, NULLS]; await run() }

interface Scenario { run: () => Promise<void>; handBack?: true }
const SCENARIOS: Record<string, Scenario> = {
  'flag-off-first-review': { run: firstClassic },
  'flag-off-delta-review': { run: async () => { await firstClassic(); push(); found = [POOL]; await run() } },
  'flag-off-reply': { run: async () => { await firstClassic(); humanReply(1, 'Why is this a problem?'); await run() } },
  'flag-off-dedup': { run: async () => { await firstClassic(); await run() } },
  'flag-on-unset-first-review': { run: async () => { setFlag(true); await firstClassic() } },
  'flag-on-threads-first-review': { run: async () => { setFlag(true, 'threads'); await firstClassic() } },
  'flag-on-bogus-first-review': { run: async () => { setFlag(true, 'bogus'); await firstClassic() } },
  'flag-on-unset-reply': { run: async () => { setFlag(true); await firstClassic(); humanReply(1, 'Why?'); await run() } },
  'compact-on-classic-review-footer': {
    handBack: true,
    run: async () => { await firstClassic(); setFlag(true, 'compact'); push(); found = [POOL]; await run() },
  },
  'compact-on-classic-reply-footer-only': {
    handBack: true,
    run: async () => {
      // The root is a person's quote of a review, so only the child's reply footer is the agent's own classic comment.
      const quoted = renderReview(object([POOL])) + buildReviewFooter('review-bot', 'claude-sonnet-5-5', 'default', 1, F1.slice(0, 12), 'abc1234')
      const t = fake.addThread(quoted, { author: { id: HUMAN_ID, displayName: 'Jane Doe' } })
      fake.addComment(t.id, `An earlier answer.

${buildReplyFooter('review-bot', 'claude-sonnet-5-5')}`, { author: fake.bot })
      humanReply(t.id, 'Why is this a problem?')
      setFlag(true, 'compact')
      found = [NULLS]
      await run()
    },
  },
  'compact-on-classic-reply-after-hand-back': {
    handBack: true,
    run: async () => { await firstClassic(); setFlag(true, 'compact'); humanReply(1, 'Why is this a problem?'); await run(); humanReply(1, 'And this one?'); await run() },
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
  steps.length = 0
  fake = new FakeAzure({ lastMergeSourceCommit: F1, lastMergeTargetCommit: M0 })
  const base = { 'src/one.ts': lines('one'), 'src/two.ts': lines('two'), 'src/three.ts': lines('three') }
  fake.add(M0, [], {})
  fake.add(F1, [M0], base)
  fake.add(F2, [F1], { ...base, 'src/one.ts': lines('one').replace('one 5', 'const pool = createPool({ max: 5 })') })
  clientMock.get.mockImplementation(fake.get)
  clientMock.post.mockImplementation(fake.post)
  clientMock.patch.mockImplementation(fake.patch)
  adapter = new AzureDevOpsAdapter('https://dev.azure.com', 'org', 'proj', 'pat')
  adapter.setRepoSlug('repo')
  setFlag(false)
  delete cfg.reply.mode
  vi.mocked(loadPrompt).mockResolvedValue({ content: 'System prompt here', source: 'repo' } as never)
  vi.mocked(fetchContext).mockResolvedValue([])
  logSpy.mockImplementation(() => {})
  warnSpy.mockImplementation(() => {})
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs() })

const recording = process.env.RECORD_AZURE_CLASSIC_GOLDEN === '1'

describe('classic Azure DevOps golden at 66059fe', () => {
  for (const [name, scenario] of Object.entries(SCENARIOS)) {
    it(name, async () => {
      await scenario.run()
      const actual = snapshot()
      const file = new URL(`${name}.json`, DIR)
      if (recording) {
        mkdirSync(DIR, { recursive: true })
        writeFileSync(file, JSON.stringify(actual, null, 2) + '\n')
      }
      expect(existsSync(file), `fixture ${name}.json is missing`).toBe(true)
      if (scenario.handBack) {
        const { pairs, handedBack } = withoutHandBackReads(actual)
        expect(pairs, 'one identity + threads read per handed-back run').toBe(handedBack)
      }
      const expected = JSON.parse(readFileSync(file, 'utf-8'))
      // The one intended change since 66059fe: classic review threads are created without status so they never block comment resolution.
      const created = new Set<string>()
      for (const w of expected.writes) {
        if (w.method === 'POST' && /\/pullRequests\/\d+\/threads$/.test(w.url)) { delete w.data.status; created.add(w.data.comments?.[0]?.content) }
      }
      for (const t of expected.threads) if (created.has(t.comments?.[0]?.content)) delete t.status
      expect(actual).toEqual(expected)
    })
  }
})

describe('bot identity in the fake', () => {
  it('is a lowercase guid, like Azure author ids', () => {
    expect(BOT_ID).toBe(BOT_ID.toLowerCase())
  })
})
