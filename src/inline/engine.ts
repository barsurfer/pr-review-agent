import { config, type InlineHide } from '../config.js'
import type { LLMUsage } from '../llm/shared.js'
import { addUsage } from '../review/bundled.js'
import type { FileContext } from '../context/fetcher.js'
import { activeLenses, resolvePlacements } from '../review/lenses.js'
import { finalizeContextSections, markSectionsPosted, type OpenAnchor } from '../review/lens-sections.js'
import { parseSectionBlocks, type SectionBlock } from '../review/section-render.js'
import { headMatches } from '../review/checked-commit.js'
import { countFindings, isNoChange, hasReviewFooter, hasReplyFooter } from '../review/formatter.js'
import { CONTENT_FILTER_NOTICE_TEXT, CONTENT_FILTER_SKIP_REASON, NOTICE_HISTORY_TEXT, isNoticeSummary, noteContentFilter } from '../review/content-filter.js'
import type { RenderedFinding } from '../review/formatter.js'
import { normalizeFindingPath, parseLineRange } from '../review/findings-output.js'
import { countChangedLines, filterDiff, isPathExcluded } from '../review/parsers.js'
import { State, type OutcomeSink, type ReviewContext } from '../review/types.js'
import { estimateAttemptsCost, estimateCost, getBuildCommit, noteResult } from '../review/usage.js'
import type { AgentIdentity, MarkedThread, ProbeRoot, VCSAdapter } from '../vcs/adapter.js'
import { isLegacyFindingFormat } from '../render/finding-renderer.js'
import { markupOf } from '../render/markup.js'
import { carryNarrative, cleanAndGuard, composeSummary, fixPart, rootBody, rootIsBlock, type Guarded } from './compose.js'
import { resolveIdentity, isTrusted, parseAccountIds, agentNames, type IdentityResult } from './identity.js'
import { codeSince, createDeltaMapper, mapEntries, mapLine, matches, parseDeltaMap, type DeltaMapper, type Mapped } from './match.js'
import { planRun, type PlanFinding, type RunPlan } from './plan.js'
import { buildRegistry, inlineShape, inlineSignal, isInlineMarked, type Registry } from './registry.js'
import { contextReplies } from './replies.js'
import { planReplies, type ReplyPlan } from './reply-flow.js'
import type { ThreadView } from './replies.js'
import { buildPrior, buildOpenList, type PriorItems } from './reviewer-list.js'
import type { CodeNote, ResolvedRow, SummaryOnlyRow, ThreadRow } from './rows.js'
import { parseHistory, parseRows, resolvedBaseline, sanitizeTitle } from './rows.js'
import type { CompactRecord, Confirmation, InlineDeps, InlineEngine, InlineOutcome, InlineRecord, Listed, PriorStatus, SummaryState, ThreadEntry } from './types.js'
import { InlineWriteError, writeInline, type RootsResult, type WriteInput, type WriteResult } from './writer.js'
import { composeCompact } from './compact-compose.js'
import { dropEvents, historyMode } from './history.js'
import { ReviewEventLookupError } from '../vcs/adapter.js'
import { applyDecision, confirmBlock, entryOf, regenBlock, foldRecorded, gateClaims, gutterless, notInDelta, priorBlock, resolveEvidencePath, summaryAnswers, type GateResult } from './compact.js'
import { normalizeFindingPath as normalizePath } from '../review/findings-output.js'
import { WIDEN_CAP, MAX_SIDE_CHARS, checkSinceFound, sinceFoundBlock, type SinceFoundItem, type WidenStatus } from './since-found.js'
import { buildUnifiedFilePatch, PatchBoundError } from '../vcs/unified-patch.js'
import { MAX_FINDING_NUMBER, OPEN_CAP, SEV_RANK, byRank, helpIsStale, judgedSummary, parseSummaryLine, isClosed, isOpen, parseCompactBody, parseCompactHistory, parseCompletedLine, oneLine, wordCut, type Finding, type LedgerState, type Status } from './compact-rows.js'
import { runCompactSummaryReplies, type AppliedDecision } from './compact-replies.js'
import { runFixConfirm, runFixRegen, type FixConfirmation } from '../review/client.js'
import { sanitizeBodyWithoutFix } from '../review/judge-decisions.js'
import { splitDiffByFile } from '../review/bundler.js'
import { ContentFilterError } from '../llm/shared.js'
import { mentionVerdict, identityLine, logMention, hasMentionShapedId } from '../vcs/mention-filter.js'
import { replyModeFor } from '../review/reply-mode.js'
import { refuseCall } from '../review/bundled.js'

type OkIdentity = Extract<IdentityResult, { status: 'api' | 'setting_only' }>
type Capable = VCSAdapter & Required<Pick<VCSAdapter, 'listMarkedThreads' | 'postTopLevelComment' | 'postThreadComment' | 'editComment'>>

const isCompactCapable = (a: VCSAdapter): a is Capable =>
  typeof a.listMarkedThreads === 'function' && typeof a.postTopLevelComment === 'function' && typeof a.postThreadComment === 'function' && typeof a.editComment === 'function'

const isCapable = (a: VCSAdapter): a is Capable => isCompactCapable(a) && typeof a.postInlineComment === 'function'

const STOPPED: readonly InlineOutcome[] = ['concurrent_run', 'head_moved_skip', 'head_moved_partial', 'head_check_failed', 'identity_mismatch', 'force_invalidate_failed']

// Same footer test as the legacy flow, but only the agent's own author id counts, so a human comment quoting a footer never moves a PR to legacy.
const hasLegacyFooter = (body: string, ids: readonly string[], authorIds: readonly string[]): boolean =>
  isTrusted(ids, authorIds) && (hasReviewFooter(body) || hasReplyFooter(body))

const isInlineOrLegacyMarked = (body: string): boolean => isInlineMarked(body) || hasReviewFooter(body) || hasReplyFooter(body)

const hidden = (what: InlineHide): boolean => config.review.inlineHide.includes(what)

const forced = (ctx: ReviewContext): boolean => ctx.force === 'clean' || ctx.force === 're-review'

const noteUrls = (ctx: ReviewContext, res: WriteResult): void => {
  noteResult(ctx, 'answer', res.answerUrl ? { url: res.answerUrl } : undefined)
  noteResult(ctx, 'review', res.summaryRoot)
}

const SEVERITY_ORDER: Record<string, number> = { HIGH: 0, MEDIUM: 1, LOW: 2 }
const NO_CHANGE_PLAIN = '### Summary\nNo reviewable changes since the last review; the earlier review stands.'
const QUIET_PLAIN = '### Summary\nNo new findings.'

export function selectInlineEngine(adapter: VCSAdapter, outcomeSink?: OutcomeSink): InlineEngine | undefined {
  if (!config.review.inlineReviews) {
    if (config.review.inlineView === 'compact' && !outcomeSink) console.warn('INLINE_VIEW=compact has no effect while ENABLE_INLINE_REVIEWS is off')
    return undefined
  }
  if (outcomeSink) {
    console.log('Inline reviews are on, but this is a benchmark run - using the legacy flow')
    return undefined
  }
  if (isCapable(adapter)) return new Engine(adapter)
  if (isCompactCapable(adapter)) {
    if (config.review.inlineView === 'compact') return new Engine(adapter, true)
    console.warn('Inline threads view is Bitbucket only; new PRs use the classic flow, PRs with a compact summary continue in it')
    return undefined
  }
  console.log('Inline reviews are on, but this VCS does not support them (Bitbucket only) - using the legacy review flow')
  return undefined
}

// Built by the probe when a trusted summary exists but the flag or view setting would not have started an engine.
export function continueInline(adapter: VCSAdapter, continued: 'flag_off' | 'view_setting'): InlineEngine | undefined {
  if (isCapable(adapter)) return new Engine(adapter, false, continued)
  return isCompactCapable(adapter) ? new Engine(adapter, true, continued) : undefined
}

// A candidate needs no identity call: a compact header, or an inline shape by a configured id.
export function isProbeCandidate(root: ProbeRoot, compactOnly: boolean): boolean {
  const setting = config.review.inlineAgentAccountId ?? ''
  const configured = parseAccountIds(config.vcsProvider === 'azure' ? setting.toLowerCase() : setting)
  return !root.inline && (inlineSignal(root, configured, compactOnly) || inlineShape(root.body, true))
}

export const hasCompactSeam = (adapter: VCSAdapter): boolean => isCompactCapable(adapter)

export const adapterIsCompactOnly = (adapter: VCSAdapter): boolean => isCompactCapable(adapter) && !isCapable(adapter)

// A carried block is only as good as the lens that wrote it, so a lens no longer placed in a section drops its old rows.
const activeSectionLenses = (): string[] => {
  const placements = resolvePlacements(config.lenses).placements
  return activeLenses(config.lenses).filter(l => placements.get(l.name) === 'section').map(l => l.name)
}

const emptyRecord = (): InlineRecord => ({
  active: true, completed: false, identity: 'unavailable', summary_check: 'missing', summary: 'not_written',
  roots: { posted: 0, failed: 0, summary_only: { low: 0, no_line: 0, out_of_hunk: 0, old_side: 0, over_cap: 0, duplicate: 0 } },
  suppressed: { open_duplicate: 0, resolved: 0, in_run_duplicate: 0 }, raised_over_resolved: 0,
  answers: { threads: 0, posted: 0, failed: 0, deferred_cap: 0, limit_notes: 0, summary: 0 },
  reply_usage: null, untrusted_markers: 0, writes_reconciled: 0, rows_collapsed: 0, footer_lines_removed: 0,
})

const emptyCompact = (): CompactRecord => ({ rows: { open: 0, fixed: 0, ignored: 0 }, new: 0, reopened: 0, ledger_entries: 0, dropped: 0, unlisted: 0, fixed_claims: [], decisions: [] })

// Far below the judge's input budget: a regeneration is a side call, so it gets the strongest few findings and a slice of each file.
const REGEN_MAX_ROWS = 10
const REGEN_FILE_CHARS = 20_000
const REGEN_TOTAL_CHARS = 120_000
const TARGET_MERGE_LABEL = 'target branch merged in · not re-reviewed'
const NO_CHANGES_LABEL = 'no reviewable changes · not re-reviewed'
const NOTHING_LABEL = 'reviewed · nothing to report'

interface CompactSession {
  findings: Finding[]
  ledger: LedgerState
  salvaged: boolean
  claimsOk: boolean
  deltaDiff: string
  deltaBase: string
  lastHead: string
  decisions?: { through: string; applied: AppliedDecision[] }
  folded: number
  helpStale: boolean
  version: 1 | 2 | null
  defaultBase: string
  retired: { fixed: number; ignored: number }
  untracked: number
  untrackedRun: number
  delta: boolean
  // 'all' keeps every carried fix, 'delta' those whose file the delta left alone, 'none' none.
  carry: 'all' | 'delta' | 'none'
  fixRejected: number
  loadedStatus: ReadonlyMap<string, Status>
  summary?: string
}

// The diff runs synchronously, so a huge rewrite must give up rather than hold up the summary write.
// Reads start only inside this window, so a slow host cannot hold up the summary write for long.
const WIDEN_DEADLINE_MS = 60_000
const PATCH_BOUND = { timeout: 2000, maxEditLength: 4000 }

const UNCONFIRMED_CLAIM: ReadonlySet<string> = new Set(['g1', 'g2', 'g3', 'judge_unsure', 'judge_missing'])

interface ClaimState { row: Finding; evidence: string; section: string; path: string; evidencePath?: string; evidenceSection?: string; rowContext?: string; evidenceFile?: string; verdict?: FixConfirmation['verdict'] | 'missing' }
type ClaimLogEntry = { accepted: boolean; reason: string; evidence_file?: string; detail?: 'comment' | 'moved' }
interface WidenSlot { claim: { id: string; evidence: string; evidence_file?: string }; reason: 'g2' | 'g3'; cross: boolean }
type WidenMeta = { window: 'delta' | 'since_found'; widen: { status: WidenStatus; found?: string; delta_reason: 'g2' | 'g3' } }
type Reported = ReadonlyArray<{ title: string; file?: string; lines?: string }>
type Side = { text: string } | 'missing'

interface Session {
  identity: OkIdentity
  reg: Registry
  threads: MarkedThread[]
  state: SummaryState
  head: string
  head12: string
  who: { ids: string[]; names: string[] }
  summaryRootId?: string
  history: string[]
  carry: { plain?: string; summaryOnly: SummaryOnlyRow[]; sections: SectionBlock[] }
  afterNotice: boolean
  completed: number
  // Undefined when the previous summary gave no resolved rows to compare against.
  prevResolved?: ReadonlySet<string>
}

interface Geo { file: string; lines?: string; base: string }

interface RunSource {
  plain: string
  findings: PlanFinding[]
  carriedSummaryOnly?: readonly SummaryOnlyRow[]
  todoSection: string
  historyText: (r: RootsResult, shown?: ReadonlyMap<string, number>) => string
  declined?: boolean
  notice?: boolean
  sections?: SectionBlock[]
  compact?: { label?: string; noClaims?: boolean }
  summary?: string
}

const lineString = (m: Mapped): string | undefined =>
  m.line === undefined ? undefined : m.end !== undefined && m.end > m.line ? `${m.line}-${m.end}` : String(m.line)

function rangeString(lines: string | undefined): string | undefined {
  const r = parseLineRange(lines)
  return r ? (r.end > r.start ? `${r.start}-${r.end}` : String(r.start)) : undefined
}

const toPlanFinding = (f: { severity: 'HIGH' | 'MEDIUM' | 'LOW'; title: string; body: string; file?: string; lines?: string; proposal?: string; bodyWithoutFix?: string }, paths: readonly string[]): PlanFinding => {
  const fix = config.judge.suggestedFixes ? fixPart(f) : undefined
  return {
    severity: f.severity, title: f.title, body: f.body,
    ...(f.file ? { file: normalizeFindingPath(f.file, paths) } : {}), ...(f.lines ? { lines: f.lines } : {}), ...(fix ? { fix } : {}),
  }
}

class Engine implements InlineEngine {
  prior?: { block: string }
  judgeOpen?: { block: string }
  replyUsage?: LLMUsage
  openAnchors?: OpenAnchor[]
  private carriedAnchors: OpenAnchor[] = []
  private rec: InlineRecord = emptyRecord()
  private s?: Session
  private priorBase?: PriorItems
  private finished = false
  private build?: string
  compact?: boolean
  private cs?: CompactSession
  private history: ReturnType<typeof historyMode> = { mode: 'footer' }
  private renders = new Map<string, { n: number; c7: string; parts: string }>()
  private claims = new Map<string, ClaimState>()
  private claimLog = new Map<string, ClaimLogEntry>()
  private widenable = new Map<string, WidenSlot>()
  private widenMeta = new Map<string, WidenMeta>()
  private sinceFound = new Map<string, SinceFoundItem>()
  private sawBundle = false
  private prDiff?: string
  private rawCandidates: Array<{ title: string; file?: string; lines?: string }> = []

  constructor(private readonly adapter: Capable, private readonly compactOnly = false, private readonly continued?: 'flag_off' | 'view_setting') {
    if (continued) this.rec.continued = continued
  }

  record(): InlineRecord { return this.rec }

  private buildId(): string { return (this.build ??= getBuildCommit()) }

  priorFor(files: string[]): { block: string } | undefined {
    if (this.compact) return this.prior && this.cs ? priorBlock(this.cs.findings, this.s!.state.n, this.cs.lastHead, files, this.priorOpts()) : undefined
    return this.priorBase ? buildPrior(this.priorBase, files) : undefined
  }

  claimIdsFor(files?: string[]): string[] {
    if (!this.cs?.claimsOk || !this.prior) return []
    const ids = priorBlock(this.cs.findings, this.s!.state.n, this.cs.lastHead, files, this.priorOpts())?.ids ?? []
    if (ids.length > 0 && config.review.compactCrossFileFixes) this.rec.compact!.cross_file_fixes = true
    return ids
  }

  // Open rows listed for a bundle only because the setting widens its prior block.
  outsideIdsFor(files: string[]): string[] {
    if (!config.review.compactCrossFileFixes || !this.cs || !this.prior) return []
    const own = new Set(priorBlock(this.cs.findings, this.s!.state.n, this.cs.lastHead, files)?.ids ?? [])
    return (priorBlock(this.cs.findings, this.s!.state.n, this.cs.lastHead, files, this.priorOpts())?.ids ?? []).filter(id => !own.has(id))
  }

  private priorOpts(): { allOpen: true } | undefined {
    return config.review.compactCrossFileFixes ? { allOpen: true } : undefined
  }

  // A claim reaching outside its bundle is gated after all bundles, so G4 sees every bundle's re-reports.
  private reachesOutside(p: PriorStatus, files: readonly string[]): boolean {
    const cs = this.cs!
    const row = cs.findings.find(f => f.id === p.id)
    const dm = parseDeltaMap(cs.deltaDiff)
    if (row?.file && !files.includes(dm.get(row.file)?.newPath ?? row.file)) return true
    const evidence = p.evidence_file ? resolveEvidencePath(p.evidence_file, dm, splitDiffByFile(cs.deltaDiff)) : undefined
    return !!evidence && !files.includes(evidence)
  }

  confirmFor(input: { priorStatus?: PriorStatus[]; noChange?: boolean; candidates: ReadonlyArray<{ title: string; file?: string; lines?: string }>; files?: string[] }): { block: string; ids: string[]; crossFile?: true } | undefined {
    if (!this.cs) return undefined
    if (input.files) this.sawBundle = true
    // The merged findings are judge-filtered, so a re-report one bundle's judge dropped must still reach G4.
    if (config.review.compactCrossFileFixes) this.rawCandidates.push(...input.candidates)
    if (!input.priorStatus) return undefined
    const here = (p: PriorStatus): boolean => !config.review.compactCrossFileFixes || !input.files || !this.reachesOutside(p, input.files)
    const fresh = input.priorStatus.filter(p => p.status === 'fixed' && !this.claimLog.has(p.id) && here(p))
    if (fresh.length > 0) this.gate(fresh, input.candidates, input.noChange === true)
    if (!config.judge.model) return undefined
    const open = [...this.claims.entries()].filter(([, c]) => c.verdict === undefined && (!input.files || input.files.includes(c.path)))
    if (open.length === 0) return undefined
    return { block: this.claimsBlock(open), ids: open.map(([id]) => id), ...(open.some(([, c]) => c.evidencePath) ? { crossFile: true as const } : {}) }
  }

  noteConfirmations(ids: readonly string[], entries: readonly Confirmation[] | undefined): void {
    for (const id of ids) {
      const claim = this.claims.get(id)
      if (claim) claim.verdict = entries?.find(e => e.id === id)?.verdict ?? 'missing'
    }
  }

  judgeOpenFor(files: string[]): { block: string } | undefined {
    return this.priorBase && this.s ? buildOpenList(this.priorBase, this.s.head12, files) : undefined
  }

  async step(state: State, ctx: ReviewContext, deps: InlineDeps): Promise<State> {
    if (ctx.filteredDiff) this.prDiff = ctx.filteredDiff
    if (this.finished) return deps.transition(state, ctx)
    if (!this.s && state !== State.CHECK_PREVIOUS_REVIEWS) return deps.transition(state, ctx)
    switch (state) {
      case State.CHECK_PREVIOUS_REVIEWS: return this.load(ctx, deps)
      case State.CHECK_NO_CHANGE: return this.checkNoChange(ctx, deps)
      case State.JUDGE_REVIEW: return this.judge(ctx, deps)
      case State.POST_REVIEW: return this.compose(ctx, deps, false)
      case State.POST_FILTER_NOTICE: return this.filterNotice(ctx, deps)
      case State.SKIP: return ctx.action === 'NO_NEW_FINDINGS' ? this.compose(ctx, deps, true) : this.repliesOnly(ctx, deps, 'skip')
      case State.CHECK_REPLIES:
      case State.RESPOND_TO_REPLIES:
      case State.POST_REPLY_LIMIT_NOTE:
        return this.repliesOnly(ctx, deps, 'skip')
      default: return deps.transition(state, ctx)
    }
  }

  private halt(ctx: ReviewContext, outcome: InlineOutcome, reason: string): State {
    this.rec.outcome = outcome
    this.finished = true
    ctx.action = 'SKIP'
    ctx.skipReason = reason
    return State.SKIP
  }

  private async identify(): Promise<IdentityResult> {
    let api: AgentIdentity | null = null
    try {
      api = this.adapter.getAgentIdentity ? await this.adapter.getAgentIdentity() : null
    } catch (err: unknown) {
      console.warn(`  Agent identity lookup failed (${(err as Error)?.message})`)
    }
    // Azure ids are lowercase GUIDs while a setting is often pasted upper-case, and resolveIdentity compares exactly.
    const setting = config.vcsProvider === 'azure' ? config.review.inlineAgentAccountId.toLowerCase() : config.review.inlineAgentAccountId
    return resolveIdentity(api, setting)
  }

  private async load(ctx: ReviewContext, deps: InlineDeps): Promise<State> {
    const head = ctx.prInfo!.sourceCommit
    const head12 = head.slice(0, 12)
    console.log('Loading inline review state...')
    const identity = await this.identify()
    if (identity.status === 'unavailable') {
      if (this.continued) console.log('Skipping: this PR has a compact summary, but the agent identity is unavailable (set AGENT_ACCOUNT_ID); not posting a classic review beside it')
      return this.halt(ctx, 'identity_unavailable', 'the agent identity is unavailable (no adapter lookup and no AGENT_ACCOUNT_ID); nothing was posted')
    }
    if (identity.status === 'identity_mismatch') return this.halt(ctx, 'identity_mismatch', identity.reason)
    this.rec.identity = identity.status === 'api' ? 'api' : 'setting'

    const listed = await this.adapter.listMarkedThreads(ctx.prId, isInlineOrLegacyMarked)
    for (const t of listed) {
      if (!t.root.inline && inlineShape(t.root.body, this.compactOnly) && !isTrusted(identity.ids, t.root.authorIds)) console.log(`  Ignoring a summary-shaped comment by ${t.root.author}: not the agent`)
    }
    // A probe-started run needs a trusted summary; without one the PR is not inline and classic continues untouched.
    if (this.continued && !listed.some(t => inlineSignal(t.root, identity.ids, this.compactOnly))) {
      this.finished = true
      this.rec = { active: false, reason: 'untrusted_summary' }
      return deps.transition(State.CHECK_PREVIOUS_REVIEWS, ctx)
    }
    const threads = listed.filter(t => isInlineMarked(t.root.body))
    const reg = buildRegistry(threads, identity)
    this.rec.untrusted_markers = reg.untrusted
    if (reg.status === 'identity_mismatch') return this.halt(ctx, 'identity_mismatch', reg.reason)

    const sel = reg.summary
    // --force clean is an explicit manual override, so it starts a fresh inline review even beside legacy comments.
    if (ctx.force !== 'clean' && sel.kind === 'none' && reg.entries.length === 0 && listed.some(t => hasLegacyFooter(t.root.body, identity.ids, t.root.authorIds) || t.comments.some(c => hasLegacyFooter(c.body, identity.ids, c.authorIds)))) {
      console.log('  This PR has legacy agent comments and no inline summary - using the legacy review flow for this run')
      this.finished = true
      this.rec = { active: false, reason: 'legacy_pr' }
      return deps.transition(State.CHECK_PREVIOUS_REVIEWS, ctx)
    }
    this.rec.summary_check = sel.kind === 'none' ? 'missing' : sel.check
    if (sel.kind === 'found' && sel.inherited) this.rec.inherited = true
    // The first summary decides the view for good; only a PR with nothing inline yet follows the setting.
    const compactView = sel.kind === 'found' ? sel.compact === true : reg.entries.length === 0 && config.review.inlineView === 'compact'
    // A compact-only adapter cannot write finding threads, so a PR already on the threads view goes to the legacy flow.
    if (this.compactOnly && !compactView) {
      console.log('  This PR has threads-view inline comments, which this VCS cannot continue - using the legacy review flow for this run')
      this.finished = true
      this.rec = { active: false, reason: 'threads_unsupported' }
      return deps.transition(State.CHECK_PREVIOUS_REVIEWS, ctx)
    }
    if (this.continued) {
      const view = compactView ? 'compact' : 'threads'
      console.log(`Continuing the ${view} view from the agent's summary (${this.continued === 'flag_off' ? 'ENABLE_INLINE_REVIEWS is off' : 'INLINE_VIEW is not compact'}): REPLY_MODE=${replyModeFor(view, config.reply.mode)}, LOW threads ${config.review.inlineLowThreads ? 'on' : 'off'}, INLINE_HIDE=${config.review.inlineHide.join(',') || 'none'}`)
    }
    if (compactView && sel.kind === 'found' && !sel.inherited && isTrusted(identity.ids, sel.comment.authorIds)) await this.adapter.unblockSummary?.(ctx.prId, sel.comment.id, ctx.dryRun)
    if (compactView) return this.loadCompact(ctx, deps, { identity, reg, threads, sel, head, head12 })
    const valid = sel.kind === 'found' && sel.check === 'valid' && sel.state ? sel : undefined
    const state: SummaryState = valid?.state ?? { n: 0, commits: [] }
    const rows = valid ? parseRows(valid.comment.body) : undefined
    // A notice summary reviewed nothing, so the next run cannot treat its head as a reviewed base.
    const afterNotice = !!valid && isNoticeSummary(valid.comment.body)
    // A notice takes a state number but reviewed nothing, so reviews completed are counted from the history lines that are not notices.
    const completed = afterNotice ? parseHistory(valid.comment.body).filter(l => !l.endsWith(` · ${NOTICE_HISTORY_TEXT}`)).length : state.n
    const summaryOnly: Listed[] = (rows?.summaryOnly ?? []).map(r => ({ severity: r.severity, title: r.title, gist: r.body ?? '', ...(r.file ? { file: r.file } : {}), ...(r.lines ? { lines: r.lines } : {}) }))
    this.s = {
      identity, reg, threads, state, head, head12, who: { ids: identity.ids, names: agentNames(identity.ids, identity.names, threads) },
      ...(sel.kind === 'found' ? { summaryRootId: sel.comment.id } : {}),
      history: valid ? parseHistory(valid.comment.body) : [],
      carry: { ...(valid && !afterNotice ? { plain: carryNarrative(valid.comment.body) ?? undefined } : {}), summaryOnly: rows?.summaryOnly ?? [], sections: valid && !afterNotice ? parseSectionBlocks(valid.comment.body) : [] },
      afterNotice, completed, ...(rows && resolvedBaseline(rows) ? { prevResolved: resolvedBaseline(rows) } : {}),
    }
    // Recorded ranges only, with no line mapping: an old thread whose code moved simply stops suppressing a section place.
    this.openAnchors = reg.entries.filter(e => !e.resolved && e.file).map(e => ({ file: e.file, ...(e.lines ? { lines: e.lines } : {}) }))
    // Summary-only rows only guard places on runs that carry them, so a fresh review is not suppressed by rows it drops.
    this.carriedAnchors = (rows?.summaryOnly ?? []).filter(r => r.file).map(r => ({ file: r.file!, ...(r.lines ? { lines: r.lines } : {}) }))
    console.log(`  Summary ${this.rec.summary_check}, ${reg.entries.length} finding thread(s), review ${state.n} completed`)
    if (replyModeFor('threads', config.reply.mode) === 'mention') this.warnMentionIds('Threads', identity)

    if (!forced(ctx) && state.commits.includes(head12)) {
      console.log(`  Head ${head12} was already reviewed - checking for unanswered questions...`)
      if (ctx.checkedCommit && headMatches(ctx.checkedCommit, head)) ctx.dedupHit = 'checked_commit'
      deps.markHeadChecked(ctx)
      this.rec.completed = true
      ctx.reviewNumber = state.n
      ctx.previousReviews = []
      return this.repliesOnly(ctx, deps, 'dedup')
    }

    let unchanged = false
    if (!forced(ctx) && state.commits.length > 0 && !afterNotice) unchanged = await this.deltaUnchanged(ctx, deps, state.commits[state.commits.length - 1], head, head12)

    ctx.previousReviews = []
    ctx.reviewNumber = completed + 1
    if (unchanged) {
      console.log('  No reviewable changes since the last review - refreshing the summary')
      return this.writeRun(ctx, deps, this.noChangeSource(ctx.dedupHit === 'target_merge' ? TARGET_MERGE_LABEL : NO_CHANGES_LABEL))
    }

    const discussion = contextReplies(threads, this.s.who, this.s.summaryRootId)
    if (discussion.length > 0) {
      ctx.replies = discussion
      console.log(`  Found ${discussion.length} discussion comment(s) - will include in review context`)
    }
    if (ctx.force !== 'clean') {
      this.priorBase = { n: state.n, commit: state.commits[state.commits.length - 1] ?? reg.entries[reg.entries.length - 1]?.openedAt ?? head12, entries: reg.entries, summaryOnly }
      this.prior = buildPrior(this.priorBase)
      this.judgeOpen = buildOpenList(this.priorBase, head12)
    }
    return State.LOAD_PROMPT
  }

  private async deltaUnchanged(ctx: ReviewContext, deps: InlineDeps, base: string, head: string, head12: string): Promise<boolean> {
    try {
      console.log(`  Fetching delta diff (${base}..${head12})...`)
      const { filtered } = filterDiff(await ctx.adapter.getCommitDiff(base, head), config.diffExcludePatterns)
      if (countChangedLines(filtered) === 0) return true
      const delta = await deps.narrowTargetMergeDelta(ctx, base, head, filtered)
      if (delta === null) { ctx.dedupHit = 'target_merge'; return true }
      ctx.deltaDiff = delta
    } catch (err: unknown) {
      console.log(`  Delta diff fetch failed (${(err as Error)?.message}) - reviewing the full PR diff`)
      ctx.deltaFetchFailed = true
    }
    return false
  }

  private async checkNoChange(ctx: ReviewContext, deps: InlineDeps): Promise<State> {
    if (!isNoChange(ctx.reviewText ?? '')) return deps.transition(State.CHECK_NO_CHANGE, ctx)
    if (this.s!.completed === 0) throw new Error('Reviewer returned NO_CHANGE on a first review - refusing to silently skip')
    console.log('  Reviewer: NO_CHANGE')
    // Same coherence rule as legacy: a NO_CHANGE that still carries findings is not trusted as a completed check.
    const coherent = ctx.reviewObject ? ctx.reviewObject.no_change === true && ctx.reviewObject.findings?.length === 0 : ctx.reviewText === 'NO_CHANGE'
    if (!coherent) return this.repliesOnly(ctx, deps, 'incoherent', 'NO_CHANGE reported together with findings; not recorded as checked')
    return this.writeRun(ctx, deps, this.noChangeSource(NOTHING_LABEL))
  }

  // Nothing new was reviewed, so the last verified narrative and its summary-only rows must outlive the refresh.
  private noChangeSource(label: string): RunSource {
    if (this.compact) return { plain: '', findings: [], todoSection: '', historyText: () => '', compact: { label, noClaims: true } }
    const { plain, summaryOnly, sections } = this.s!.carry
    const active = new Set(sections.length ? activeSectionLenses() : [])
    return { plain: plain ?? NO_CHANGE_PLAIN, findings: [], carriedSummaryOnly: summaryOnly, todoSection: '', historyText: () => 'no change', sections: sections.filter(b => active.has(b.lens)) }
  }

  // The legacy quiet gate runs before extra-pass candidates reach the judge, so one review number 1 call keeps it open for them.
  private async judge(ctx: ReviewContext, deps: InlineDeps): Promise<State> {
    const own = ctx.reviewObject && Array.isArray(ctx.reviewObject.findings) ? countFindings(ctx.reviewObject) : { high: 0, medium: 0, low: 0 }
    const extra = (ctx.breadthFindings?.length ?? 0) + (ctx.secondLookFindings?.length ?? 0)
    if (own.high + own.medium + own.low > 0 || extra === 0) return deps.transition(State.JUDGE_REVIEW, ctx)
    const saved = ctx.reviewNumber
    ctx.reviewNumber = 1
    try {
      return await deps.transition(State.JUDGE_REVIEW, ctx)
    } finally {
      ctx.reviewNumber = saved
    }
  }

  private async compose(ctx: ReviewContext, deps: InlineDeps, quiet: boolean): Promise<State> {
    ctx.headChecked = undefined
    ctx.action = 'ERROR'
    ctx.skipReason = undefined
    let guard: Guarded | undefined
    try {
      guard = cleanAndGuard(ctx.reviewText ?? '', { judged: ctx.judgeUsage !== undefined, diff: ctx.filteredDiff ?? '', todoScan: config.review.todoScan })
    } catch (err: unknown) {
      // A quiet gate means nothing was found, so a malformed narrative must not block the clean summary.
      if (!quiet) throw err
    }
    if (!quiet && guard && !guard.ok) {
      console.log('  Review text empty or NO_CHANGE after cleanup - not writing a review')
      return this.repliesOnly(ctx, deps, 'incoherent', 'Review text empty or NO_CHANGE after cleanup')
    }
    const paths = (ctx.changedFiles ?? []).map(f => f.path)
    const reported = quiet ? [] : ctx.judgedFindings ?? ctx.reviewObject?.findings ?? []
    const found = reported.map(f => toPlanFinding(f, paths))
    const n = found.length
    if (this.cs && config.judge.suggestedFixes) this.cs.fixRejected = reported.filter((f, i) => 'proposal' in f && f.proposal && !found[i].fix).length
    if (this.compact) {
      finalizeContextSections(ctx, this.openAnchors ?? [], false)
      // A quiet run reviewed nothing, so it leaves the summary unset and the previous text is carried.
      const summary = quiet ? undefined : judgedSummary(guard?.ok ? guard.cleaned : ctx.reviewText ?? '')
      return this.writeRun(ctx, deps, { plain: '', findings: found, todoSection: '', historyText: () => '', ...(summary !== undefined ? { summary } : {}), ...(ctx.declinedBundles ? { declined: true } : {}) })
    }
    const carry = this.s!.carry
    const sections = finalizeContextSections(ctx, [...(this.openAnchors ?? []), ...(quiet ? this.carriedAnchors : [])], false)
    const next = await this.writeRun(ctx, deps, {
      ...(ctx.declinedBundles ? { declined: true } : {}),
      plain: guard?.ok ? guard.cleaned : quiet ? (carry.plain ?? QUIET_PLAIN) : QUIET_PLAIN,
      findings: found,
      ...(quiet ? { carriedSummaryOnly: carry.summaryOnly } : {}),
      todoSection: guard?.ok ? guard.todoSection : '',
      historyText: (r, shown) => this.historyText(n === 0 ? 'no findings' : `${n} finding${n === 1 ? '' : 's'}, ${r.posted.length} new thread${r.posted.length === 1 ? '' : 's'}`, ctx, r, sections, shown),
      sections,
    })
    if (this.rec.outcome === 'written') markSectionsPosted(ctx)
    return next
  }

  // Parts only append after the original text so old lines keep parsing; a zero part is omitted.
  private historyText(base: string, ctx: ReviewContext, roots: RootsResult, sections: readonly SectionBlock[] = [], shown?: ReadonlyMap<string, number>): string {
    const prev = this.s!.prevResolved
    const reported = ctx.reviewObject?.delta_stats?.resolved ?? 0
    // Without a readable previous summary every resolved thread would look new, so the part is left out.
    const byDevelopers = prev ? roots.entries.filter(e => e.resolved && !prev.has(e.id)).length : 0
    const listed = new Set(roots.entries.map(e => e.id))
    const open = roots.entries.filter(e => !e.resolved).length + roots.posted.filter(p => !listed.has(p.root.id)).length
    const counts = sections.map(b => [shown?.get(b.lens) ?? b.rows.length, b.heading] as const).filter(([n]) => n > 0).map(([n, h]) => `${n} ${h.replace(/^#+\s*/, '').toLowerCase()}`)
    return [base, reported > 0 ? `${reported} reported fixed` : '', byDevelopers > 0 ? `${byDevelopers} resolved by developers` : '', open > 0 ? `${open} open` : '', ...counts].filter(Boolean).join(' · ')
  }

  private async filterNotice(ctx: ReviewContext, deps: InlineDeps): Promise<State> {
    if (this.compact) {
      const sent = await this.writeRun(ctx, deps, { plain: '', findings: [], todoSection: '', historyText: () => '', notice: true, compact: { label: NOTICE_HISTORY_TEXT, noClaims: true } })
      if (sent !== State.DONE) return sent
      ctx.action = 'SKIP'
      ctx.skipReason = CONTENT_FILTER_SKIP_REASON
      return State.SKIP
    }
    const next = await this.writeRun(ctx, deps, {
      plain: `### Summary\n${CONTENT_FILTER_NOTICE_TEXT}`, findings: [], carriedSummaryOnly: this.s!.carry.summaryOnly, todoSection: '', historyText: () => NOTICE_HISTORY_TEXT, notice: true,
    })
    if (next !== State.DONE) return next
    ctx.action = 'SKIP'
    ctx.skipReason = CONTENT_FILTER_SKIP_REASON
    return State.SKIP
  }

  private async geoOf(e: ThreadEntry, mapper: DeltaMapper, head12: string): Promise<Geo> {
    const kept: Geo = { file: e.file || '(unknown)', ...(e.lines ? { lines: e.lines } : {}), base: e.openedAt }
    if (!e.file) return kept
    const m = await mapper.map(e.file, e.lines, e.openedAt)
    if (!m) return kept
    const lines = lineString(m)
    return { file: m.file, ...(lines ? { lines } : {}), base: head12 }
  }

  private async writeRun(ctx: ReviewContext, deps: InlineDeps, src: RunSource): Promise<State> {
    if (this.compact) return this.writeRunCompact(ctx, deps, src)
    const s = this.s!
    const mapper = createDeltaMapper(base => ctx.adapter.getCommitDiff(base, s.head), s.head12)
    const mapped = await mapEntries(s.reg.entries, mapper)
    const geo = new Map<string, Geo>()
    for (const m of mapped) geo.set(m.entry.id, await this.geoOf(m.entry, mapper, s.head12))
    const plan = planRun({ findings: src.findings, entries: mapped, diff: ctx.diff ?? '', nextK: s.reg.nextK, lowThreads: config.review.inlineLowThreads })
    for (const x of plan.summaryOnly) this.rec.roots!.summary_only[x.reason]++
    this.rec.suppressed = { open_duplicate: plan.suppressed.open.length, resolved: plan.suppressed.resolved.length, in_run_duplicate: plan.suppressed.sameRun.length }

    const replies = await this.replyPlan(ctx, mapper)
    const notes = await this.codeNotes(mapper, s.reg.entries)
    const footer = { identity: config.agentIdentity, model: hidden('model') ? undefined : config.anthropic.model, build: this.buildId() }
    // A thread that landed after an uncertain POST already carries the finding, so its stale summary-only row would list it twice.
    const carried = (src.carriedSummaryOnly ?? []).filter(c => !mapped.some(m => !m.entry.resolved && matches(m, c, 'open')))
    const buildSummary = (roots: RootsResult, state: SummaryState): string => {
      const { threads, resolved, summaryOnly } = this.rows(roots, plan, geo, carried, notes)
      const compose = (shown?: ReadonlyMap<string, number>) => composeSummary({
        review: { plain: src.plain, findings: src.findings as RenderedFinding[] },
        threads, summaryOnly, resolved, history: s.history, historyText: src.historyText(roots, shown), todoSection: src.todoSection, ...(src.declined ? { declined: true } : {}), ...(src.notice ? { notice: true } : {}),
        footer, head12: s.head12, state, agentId: s.identity.agentId, hideConfidence: hidden('confidence'), ...(src.sections ? { sections: src.sections } : {}),
      })
      // The history line must count the rows the trimmed block really shows, which is only known after a first render.
      let composed = compose()
      if (src.sections?.some(b => composed.sectionRowsShown.get(b.lens) !== b.rows.length)) composed = compose(composed.sectionRowsShown)
      this.rec.footer_lines_removed = composed.removed
      this.rec.rows_collapsed = composed.collapsed
      if (composed.sectionRowsHidden > 0) this.rec.section_rows_hidden = composed.sectionRowsHidden
      return composed.body
    }

    const res = await this.write(ctx, deps, {
      mode: 'review', nextN: s.state.n + 1, roots: plan.create,
      rootText: r => {
        if (!rootIsBlock(r.finding.severity) && !isLegacyFindingFormat()) {
          console.log(`  Thread root format: legacy (off_enum, ${r.id})`)
          ctx.findingFormatFallback = 'off_enum'
        }
        return rootBody({ severity: r.finding.severity, title: r.finding.title, body: r.finding.fix?.body ?? r.finding.body, ...(r.finding.fix ? { fixBlock: r.finding.fix.block } : {}), id: r.id, c12: s.head12, model: footer.model, build: footer.build, ...(r.was ? { was: r.was } : {}), ...(r.finding.file ? { file: r.finding.file } : {}), ...(r.finding.lines ? { lines: r.finding.lines } : {}), markup: markupOf(this.adapter) })
      },
      answers: replies.answers, notes: replies.notes, buildSummary,
      coveredByOpen: (r, ids) => mapped.some(m => ids.has(m.entry.id) && matches(m, r.finding, 'open')),
    })
    this.rec.raised_over_resolved = res.posted.filter(p => p.root.was).length
    return this.settle(ctx, res)
  }

  private rows(roots: RootsResult, plan: RunPlan, geo: ReadonlyMap<string, Geo>, carried: readonly SummaryOnlyRow[], notes: ReadonlyMap<string, CodeNote>): { threads: ThreadRow[]; resolved: ResolvedRow[]; summaryOnly: SummaryOnlyRow[] } {
    const head12 = this.s!.head12
    const threads: ThreadRow[] = []
    const resolved: ResolvedRow[] = []
    const seen = new Set<string>()
    for (const e of roots.entries) {
      seen.add(e.id)
      if (e.resolved) { resolved.push({ kind: 'resolved', id: e.id, severity: e.severity, title: e.title }); continue }
      const g = geo.get(e.id) ?? { file: e.file || '(unknown)', ...(e.lines ? { lines: e.lines } : {}), base: e.openedAt }
      threads.push({
        kind: 'thread', severity: e.severity, title: e.title, file: g.file, ...(g.lines ? { lines: g.lines } : {}), base: g.base,
        id: e.id, ...(e.was ? { was: e.was } : {}), url: e.url, ...(notes.has(e.id) ? { note: notes.get(e.id) } : {}),
      })
    }
    // A POST the listing has not caught up with yet still needs its row.
    for (const p of roots.posted) {
      if (seen.has(p.root.id)) continue
      const lines = rangeString(p.root.finding.lines) ?? String(p.root.line)
      threads.push({ kind: 'thread', severity: p.root.finding.severity, title: p.root.finding.title, file: p.root.path, lines, base: head12, id: p.root.id, ...(p.root.was ? { was: p.root.was } : {}), url: p.url })
    }
    const notThreads = [...plan.summaryOnly.map(x => x.finding), ...roots.failed.map(f => f.root.finding)]
      .sort((a, b) => (SEVERITY_ORDER[a.severity] ?? 3) - (SEVERITY_ORDER[b.severity] ?? 3))
    const summaryOnly: SummaryOnlyRow[] = notThreads.map(f => ({
      kind: 'summary_only', severity: f.severity, title: f.title, body: f.body,
      ...(f.file ? { file: f.file } : {}), ...(rangeString(f.lines) ? { lines: rangeString(f.lines) } : {}),
    }))
    return { threads, resolved, summaryOnly: [...summaryOnly, ...carried] }
  }

  // The note is measured from the marker's commit, not the row base, which moves with every re-map.
  private async codeNotes(mapper: DeltaMapper, entries: readonly ThreadEntry[]): Promise<Map<string, CodeNote>> {
    const out = new Map<string, CodeNote>()
    const head12 = this.s!.head12
    const count = { line: 0, file: 0, deleted: 0 }
    let checked = 0
    let unknown = 0
    for (const e of entries) {
      if (e.resolved) continue
      const since = e.markerAt ?? e.openedAt
      checked++
      try {
        const status = await codeSince(mapper, e.anchor, since, head12)
        if (status === 'line' || status === 'file' || status === 'deleted') { out.set(e.id, { kind: status, since: since.slice(0, 7) }); count[status]++ }
        else if (status === 'unknown') unknown++
      } catch (err: unknown) {
        console.warn(`  Code-change note for ${e.id} failed (${(err as Error)?.message}) - no note`)
      }
    }
    console.log(`  Code-change notes: ${checked} open thread(s) checked, ${count.line} line, ${count.file} file, ${count.deleted} deleted, ${unknown} unknown`)
    return out
  }

  private async replyPlan(ctx: ReviewContext, mapper: DeltaMapper): Promise<ReplyPlan> {
    const s = this.s!
    const model = config.reply.model || config.anthropic.model
    const call = { apiKey: config.llmApiKey, model, maxRetries: config.anthropic.maxRetries, diff: ctx.filteredDiff ?? ctx.diff ?? '', head12: s.head12 }
    const cs = this.cs
    const mode = replyModeFor(cs ? 'compact' : 'threads', config.reply.mode)
    if (mode === 'off') return { answers: [], notes: [], threads: 0, deferredCap: 0, summaryAnswered: false, callFailed: false, declined: [] }
    if (mode === 'mention') this.logMentionIdentity(cs ? s.threads.find(t => t.root.id === s.summaryRootId)?.root.authorIds ?? [] : undefined)
    // The summary budget grows with every completed review, so a long-lived PR never locks its developers out.
    const maxSummary = cs && config.reply.maxComments > 0 ? config.reply.maxComments * Math.max(1, s.completed) : config.reply.maxComments
    const plan = await planReplies({
      threads: s.threads, who: s.who, summaryRootId: s.summaryRootId,
      maxFinding: config.reply.maxFindingReplies, maxSummary, skipDirected: config.reply.skipDirectedElsewhere,
      mentionOnly: mode === 'mention', syntax: this.mentionSyntax(),
      ...(cs ? { summaryRun: (view: ThreadView) => runCompactSummaryReplies({ ...call, view, findings: cs.findings, review: ctx.reviewNumber, changed: new Set(cs.findings.filter(f => cs.loadedStatus.get(f.id) !== f.status).map(f => f.id)), isAgent: id => { const c = view.comments.find(x => x.id === id); return !!c && isTrusted(s.identity.ids, c.authorIds) } }) } : {}),
      call,
      status: async v => {
        const status = await codeSince(mapper, v.anchor, v.openedAt, s.head12)
        console.log(`  Finding status ${v.target}: ${status}${v.openedAt ? ` (base ${v.openedAt})` : ''}`)
        return status
      },
    })
    for (const e of plan.declined) noteContentFilter(ctx, 'reply', e)
    if (cs) {
      if (plan.threadFull) this.rec.compact!.thread_full = true
      const answer = plan.answers.find(a => a.target === 'summary')
      cs.decisions = answer && plan.decisions?.length ? { through: answer.through, applied: plan.decisions } : undefined
      this.rec.compact!.decisions = plan.decisionLog ?? []
      const g = plan.guard
      if (g && (g.stripped.length > 0 || g.outcome.length > 0 || g.state_ids.length > 0 || g.provisional?.length)) this.rec.compact!.reply_guard = g
    }
    this.rec.answers!.threads = plan.threads
    this.rec.answers!.deferred_cap = plan.deferredCap
    if (plan.usage) {
      const u = plan.usage
      // The reply's reported cost stays out of the aggregate so a reviewer with no reported cost is still estimated; the record adds the reply once.
      this.replyUsage = { ...u, cost_usd: undefined }
      addUsage(ctx, this.replyUsage)
      this.rec.reply_usage = {
        model, input_tokens: u.input_tokens, output_tokens: u.output_tokens,
        cost_usd: u.cost_usd ?? (u.attempts ? estimateAttemptsCost(u.attempts, model) : estimateCost({ input: u.input_tokens, output: u.output_tokens, cache_read: u.cache_read_input_tokens ?? 0, cache_write: u.cache_creation_input_tokens ?? 0 }, model)),
      }
    }
    return plan
  }

  private async write(ctx: ReviewContext, deps: InlineDeps, parts: Pick<WriteInput, 'mode' | 'nextN' | 'roots' | 'rootText' | 'answers' | 'notes' | 'buildSummary' | 'coveredByOpen' | 'keepState' | 'writeAlways'>): Promise<WriteResult> {
    // The compact view never names the model; old markers that carry one still parse.
    const s = this.s!
    try {
      const res = await writeInline({
        adapter: this.adapter, prId: ctx.prId, head: s.head, identity: s.identity, dryRun: ctx.dryRun, forced: forced(ctx),
        summary: s.reg.summary, entries: s.reg.entries, markHeadChecked: () => deps.markHeadChecked(ctx), answerMeta: { model: this.compact || hidden('model') ? undefined : config.reply.model || config.anthropic.model, build: this.buildId() }, ...parts,
      })
      if (res.summaryRoot && this.rec.compact) this.rec.compact.summary_url = res.summaryRoot.url
      noteUrls(ctx, res)
      return res
    } catch (err: unknown) {
      if (err instanceof InlineWriteError) {
        noteUrls(ctx, err.result)
        this.noteWrite(err.result, parts.mode === 'replies')
        this.rec.outcome = err.result.outcome
        this.finished = true
      }
      throw err
    }
  }

  private noteWrite(res: WriteResult, keepCompleted = false): void {
    const r = this.rec
    r.summary = res.summary
    r.roots!.posted = res.posted.length
    r.roots!.failed = res.failed.length
    r.writes_reconciled = res.reconciled
    r.answers!.posted = res.answers.posted
    r.answers!.summary = res.answers.summaryPosted
    r.answers!.failed = res.answers.failed + res.answers.uncertain
    r.answers!.limit_notes = res.notesPosted
    if (res.headMovedAt) r.head_moved_at = res.headMovedAt
    if (!keepCompleted) r.completed = res.headRecorded
    if (res.answerCorrected && r.compact) r.compact.answer_corrected = res.answerCorrected
    const decided = this.cs?.decisions
    if (decided && !res.postedAnswers?.some(p => p.through === decided.through)) {
      r.compact!.decisions = r.compact!.decisions.map(d => (d.accepted ? { ...d, accepted: false, reason: 'not_posted' } : d))
    }
  }

  private async repliesOnly(ctx: ReviewContext, deps: InlineDeps, kind: 'dedup' | 'skip' | 'incoherent', reason?: string): Promise<State> {
    const plan = await this.replyPlan(ctx, createDeltaMapper(base => ctx.adapter.getCommitDiff(base, this.s!.head), this.s!.head12))
    let res: WriteResult | undefined
    const folded = ((this.cs?.folded ?? 0) > 0 || !!this.cs?.helpStale) && kind === 'dedup'
    const refresh = !!this.cs?.decisions || folded
    if (plan.answers.length > 0 || plan.notes.length > 0 || folded) {
      try {
        res = await this.write(ctx, deps, refresh
          ? { mode: 'review', keepState: true, writeAlways: folded, nextN: this.s!.state.n, roots: [], rootText: () => '', answers: plan.answers, notes: plan.notes, buildSummary: (roots, state, created) => this.renderCompact(ctx, roots, state, { newIds: new Set(), refresh: true, created }) }
          : { mode: 'replies', nextN: this.s!.state.n + 1, roots: [], rootText: () => '', answers: plan.answers, notes: plan.notes })
        if (refresh && res.outcome === 'written') {
          res.outcome = 'replies_only'
          if (res.summary !== 'not_written') this.rec.compact!.refreshed = true
        }
      } catch (err: unknown) {
        // Legacy never calls the reply model after a skip, so a failed attempt there must leave the legacy SKIP alone.
        if (kind === 'dedup' || !(err instanceof InlineWriteError) || err.result.outcome !== 'write_failed') throw err
      }
    }
    if (res) {
      this.noteWrite(res)
      // The head was completed by an earlier run, so a replies-only write never changes that.
      this.rec.completed = kind === 'dedup'
    }
    this.finished = true
    if (res && STOPPED.includes(res.outcome)) return this.skipFor(ctx, res.outcome, res)
    const posted = res ? res.answers.posted + res.notesPosted : 0
    // Only a dedup run fails like legacy RESPOND_TO_REPLIES; after a skip or an unrecorded review the reply attempt is a bonus.
    if (plan.callFailed && posted === 0 && kind === 'dedup') {
      this.rec.outcome = 'dedup'
      const err = plan.error ?? new Error('Reply model call failed')
      // The engine already counted this usage; review() would add it again at the reviewer price.
      Reflect.deleteProperty(err, 'usage')
      throw err
    }
    this.rec.outcome = kind === 'incoherent' ? 'incoherent_no_change' : res && res.outcome !== 'replies_only' ? res.outcome : posted > 0 ? 'replies_only' : kind === 'dedup' ? 'dedup' : 'skipped'

    if (kind === 'incoherent') { ctx.action = 'NO_CHANGE'; ctx.skipReason = reason; return State.SKIP }
    if (posted > 0 || (res?.outcome === 'dry_run' && plan.answers.length > 0)) {
      ctx.action = 'REPLY'
      ctx.skipReason = undefined
      return State.DONE
    }
    // Only the dedup path owns the DEDUP_SKIP label; any other skip keeps the reason the legacy flow gave it.
    if (kind === 'dedup') {
      ctx.action = 'DEDUP_SKIP'
      ctx.skipReason = replyModeFor(this.cs ? 'compact' : 'threads', config.reply.mode) === 'off' ? 'head already reviewed; replies are off (REPLY_MODE=off)' : 'head already reviewed and no unanswered questions'
    }
    return State.SKIP
  }

  private settle(ctx: ReviewContext, res: WriteResult): State {
    this.noteWrite(res)
    this.rec.outcome = res.outcome
    this.finished = true
    if (STOPPED.includes(res.outcome)) return this.skipFor(ctx, res.outcome, res)
    ctx.action = this.s!.completed === 0 ? 'REVIEW' : 'RE_REVIEW'
    ctx.skipReason = undefined
    return State.DONE
  }

  private async loadCompact(ctx: ReviewContext, deps: InlineDeps, a: { identity: OkIdentity; reg: Registry; threads: MarkedThread[]; sel: Registry['summary']; head: string; head12: string }): Promise<State> {
    const { identity, reg, sel, head, head12 } = a
    this.compact = true
    this.history = historyMode(this.adapter)
    this.rec.view = 'compact'
    const rec = (this.rec.compact = emptyCompact())
    const found = sel.kind === 'found' ? sel : undefined
    const threads = found ? a.threads.map(t => (t.root.id === found.comment.id ? dropEvents(t, ids => isTrusted(identity.ids, ids)) : t)) : a.threads
    if (found) rec.summary_url = found.comment.url
    const valid = !!found && found.check === 'valid' && !!found.state
    const salvaged = !!found && !valid
    if (salvaged) {
      rec.salvaged = true
      console.log('  The compact summary failed its signature check - keeping its rows, distrusting its commits')
    }
    const body = found?.comment.body ?? ''
    const parsed = found ? parseCompactBody(body) : { findings: [] as Finding[], ledger: { ids: 0, seen: 0, dropped: 0 }, n: 0 as number | null, version: null, defaultBase: undefined, retired: { fixed: 0, ignored: 0 }, parked: [] as string[], hidden: 0 }
    if (found?.invalid) rec.state_invalid = found.invalid
    const state: SummaryState = valid ? found!.state! : { n: parsed.n ?? 0, commits: [] }
    const lastHead = state.commits[state.commits.length - 1] ?? head12
    for (const f of parsed.findings) if (f.file && !f.base && !f.baseUnknown) f.base = lastHead
    const afterNotice = !!found && isNoticeSummary(body)
    const completed = afterNotice ? parseCompletedLine(body) ?? parseCompactHistory(body).filter(l => !l.endsWith(` · ${NOTICE_HISTORY_TEXT}`)).length : state.n
    const summaryRootId = found?.comment.id
    const fold = foldRecorded(parsed.findings, summaryAnswers(threads, summaryRootId, identity.ids), parsed.ledger.seen, completed)
    parsed.ledger.seen = fold.seen

    this.s = {
      identity, reg, threads, state, head, head12, who: { ids: identity.ids, names: agentNames(identity.ids, identity.names, threads) },
      ...(summaryRootId ? { summaryRootId } : {}), history: found ? parseCompactHistory(body) : [], carry: { summaryOnly: [], sections: [] }, afterNotice, completed,
    }
    this.cs = { findings: parsed.findings, ledger: parsed.ledger, salvaged, claimsOk: false, folded: fold.applied, helpStale: valid && (parsed.version === 1 || helpIsStale(body, replyModeFor('compact', config.reply.mode), parsed.findings.length > 0)), deltaDiff: '', deltaBase: state.commits[state.commits.length - 1] ?? '', lastHead, version: parsed.version, defaultBase: parsed.defaultBase ?? lastHead, retired: parsed.retired, untracked: Math.max(0, parsed.hidden - parsed.parked.length), untrackedRun: 0, delta: false, carry: valid && !found.inherited && config.judge.suggestedFixes ? 'all' : 'none', fixRejected: 0, loadedStatus: new Map(parsed.findings.map(f => [f.id, f.status])), ...(config.review.compactSummary && valid && !afterNotice ? { summary: parseSummaryLine(body) } : {}) }
    if (this.cs.carry === 'none') for (const f of parsed.findings) delete f.fix
    this.openAnchors = parsed.findings.filter(f => isOpen(f) && f.file).map(f => ({ file: f.file!, ...(f.lines ? { lines: f.lines } : {}) }))
    rec.rows = { open: parsed.findings.filter(isOpen).length, fixed: parsed.findings.filter(isClosed).length, ignored: parsed.findings.filter(f => f.status === 'ignored').length }
    console.log(`  Compact summary ${this.rec.summary_check}, ${parsed.findings.length} finding(s), review ${state.n} completed`)
    this.warnCompact(identity)
    if (this.history.mode === 'events' && this.s.history.length > 0) console.log(`  Review history: ${this.s.history.length} footer line(s) dropped (COMPACT_HISTORY=events)`)
    if (ctx.dryRun && replyModeFor('compact', config.reply.mode) === 'mention') {
      const ids = new Set(identity.ids)
      const names = new Set(agentNames(identity.ids, identity.names, threads))
      for (const c of threads.find(t => t.root.id === summaryRootId)?.comments ?? []) {
        if (!isTrusted(identity.ids, c.authorIds)) console.log(`  Mention check: comment ${c.id} mentions the agent: ${mentionVerdict(c.body, ids, names, this.mentionSyntax()).matched ? 'yes' : 'no'}`)
      }
    }

    if (!forced(ctx) && valid && state.commits.includes(head12)) {
      console.log(`  Head ${head12} was already reviewed - checking for unanswered questions...`)
      if (ctx.checkedCommit && headMatches(ctx.checkedCommit, head)) ctx.dedupHit = 'checked_commit'
      deps.markHeadChecked(ctx)
      this.rec.completed = true
      ctx.reviewNumber = state.n
      ctx.previousReviews = []
      return this.repliesOnly(ctx, deps, 'dedup')
    }

    let unchanged = false
    if (!forced(ctx) && valid && state.commits.length > 0 && !afterNotice) unchanged = await this.deltaUnchanged(ctx, deps, state.commits[state.commits.length - 1], head, head12)
    this.cs.deltaDiff = ctx.deltaDiff ?? ''
    this.cs.claimsOk = ctx.force === 'off' && !salvaged && !afterNotice && !unchanged && !!ctx.deltaDiff
    this.cs.delta = this.cs.claimsOk
    if (this.cs.carry === 'all' && !unchanged) {
      this.cs.carry = this.cs.claimsOk ? 'delta' : 'none'
      if (this.cs.carry === 'none') for (const f of parsed.findings) delete f.fix
    }

    ctx.previousReviews = []
    ctx.reviewNumber = completed + 1
    if (unchanged) {
      console.log('  No reviewable changes since the last review - refreshing the summary')
      return this.writeRun(ctx, deps, this.noChangeSource(ctx.dedupHit === 'target_merge' ? TARGET_MERGE_LABEL : NO_CHANGES_LABEL))
    }
    const discussion = contextReplies(threads, this.s.who, summaryRootId)
    if (discussion.length > 0) {
      ctx.replies = discussion
      console.log(`  Found ${discussion.length} discussion comment(s) - will include in review context`)
    }
    if (ctx.force !== 'clean') this.prior = priorBlock(parsed.findings, state.n, lastHead)
    return State.LOAD_PROMPT
  }

  private mentionSyntax(): ((body: string) => string[]) | undefined {
    return this.adapter.mentionedIds ? b => this.adapter.mentionedIds!(b) : undefined
  }

  private logMentionIdentity(postedBy?: readonly string[]): void {
    const { identity, who } = this.s!
    const lookup = config.vcsProvider === 'azure' ? 'connectionData' : 'adapter lookup'
    const source = identity.status === 'api' ? `${lookup}${identity.previous?.length ? ' + AGENT_ACCOUNT_ID (previous ids)' : ''}` : 'AGENT_ACCOUNT_ID'
    logMention(identityLine(identity.ids, who.names, source, postedBy))
  }

  private warnMentionIds(view: 'Compact' | 'Threads', identity: OkIdentity): void {
    // Picker mentions carry the account id, so an id that is neither shape cannot match one.
    if (!this.mentionSyntax() && !hasMentionShapedId(identity.ids)) {
      console.warn(`  ${view} view: none of the agent ids looks like a mention id (24 hex or NNN:uuid); set AGENT_ACCOUNT_ID so picker mentions are recognised`)
    }
  }

  private warnCompact(identity: OkIdentity): void {
    if (replyModeFor('compact', config.reply.mode) === 'mention') this.warnMentionIds('Compact', identity)
    if (activeSectionLenses().length > 0) console.warn('  Compact view has no Cleanup block: the section lens still runs but its rows are not shown')
  }

  private gate(claims: ReadonlyArray<{ id: string; evidence: string; evidence_file?: string; bundle?: readonly string[] }>, candidates: ReadonlyArray<{ title: string; file?: string; lines?: string }>, noChange: boolean): void {
    const cs = this.cs!
    const rows = new Map(cs.findings.map(f => [f.id, f]))
    const results: GateResult[] = cs.claimsOk && !noChange
      ? gateClaims({ claims, rows, deltaDiff: cs.deltaDiff, deltaBase: cs.deltaBase, candidates, prDiff: this.prDiff ?? '' })
      : claims.map(c => ({ id: c.id, reason: 'g1' as const, evidence: c.evidence, ...(c.evidence_file?.trim() ? { evidenceFile: c.evidence_file.trim().slice(0, 200) } : {}) }))
    for (const r of results) {
      this.claimLog.set(r.id, { accepted: false, reason: r.reason, ...(r.evidenceFile ? { evidence_file: r.evidenceFile } : {}), ...(r.detail ? { detail: r.detail } : {}) })
      if (r.evidenceFile && r.evidenceFile !== rows.get(r.id)?.file) console.log(`  Fixed claim ${r.id}: evidence in another file (${r.evidenceFile}) - ${r.reason}${r.detail ? ` (${r.detail})` : ''}`)
      if ((r.reason === 'g2' || r.reason === 'g3') && !r.detail && cs.claimsOk && !noChange) {
        const claim = claims.find(c => c.id === r.id)
        const wide = claim && notInDelta(claim, rows.get(r.id), cs.deltaDiff, cs.deltaBase, this.prDiff)
        if (wide) this.widenable.set(r.id, { claim: { id: claim.id, evidence: claim.evidence, ...(claim.evidence_file ? { evidence_file: claim.evidence_file } : {}) }, reason: r.reason, cross: wide.cross })
      }
      if (r.reason === 'ok') this.claims.set(r.id, { row: rows.get(r.id)!, evidence: r.evidence, section: r.section!, path: r.file!, ...(r.evidenceFile ? { evidenceFile: r.evidenceFile } : {}), ...(r.evidenceSection !== undefined ? { evidencePath: r.evidenceFile, evidenceSection: r.evidenceSection, ...(r.rowContext ? { rowContext: r.rowContext } : {}) } : {}) })
    }
  }

  private claimsBlock(entries: ReadonlyArray<[string, ClaimState]>): string {
    return confirmBlock(entries.map(([, c]) => ({ row: c.row, evidence: c.evidence, section: c.section, base: this.cs!.deltaBase, ...(c.evidencePath ? { evidenceFile: c.evidencePath, evidenceSection: c.evidenceSection, ...(c.rowContext ? { rowContext: c.rowContext } : {}) } : {}) })))
  }

  // The reviewer proposes, the gates and the judge confirm: a claim nobody judged yet gets one call of its own.
  private async resolveClaims(ctx: ReviewContext, n: number): Promise<void> {
    const cs = this.cs!
    const rec = this.rec.compact!
    const reported = [...this.rawCandidates, ...(ctx.reviewObject?.findings ?? []), ...(ctx.breadthFindings ?? []), ...(ctx.secondLookFindings ?? []), ...(ctx.lensRuns ?? []).flatMap(r => r.findings)]
    if (ctx.priorStatus && cs.claimsOk) {
      const fresh = ctx.priorStatus.filter((p, i, all) => p.status === 'fixed' && !this.claimLog.has(p.id) && all.findIndex(q => q.id === p.id && q.status === 'fixed') === i)
      if (fresh.length > 0) this.gate(fresh, reported, ctx.reviewObject?.no_change === true)
    }
    const pending = [...this.claims.entries()].filter(([, c]) => c.verdict === undefined)
    if (pending.length > 0 && config.judge.model) {
      const model = config.judge.model
      const sections = splitDiffByFile(ctx.filteredDiff ?? '')
      const diff = [...new Set(pending.flatMap(([, c]) => (c.evidencePath ? [c.path, c.evidencePath] : [c.path])))].map(p => sections.get(p) ?? '').join('')
      const crossFile = pending.some(([, c]) => c.evidencePath)
      try {
        const r = await runFixConfirm(config.llmApiKey, model, config.judge.maxRetries, config.anthropic.maxTokens, config.judge.effort, diff, { block: this.claimsBlock(pending), ids: pending.map(([id]) => id), ...(crossFile ? { crossFile: true } : {}) }, config.review.lineNumbers)
        addUsage(ctx, r.usage)
        ;(ctx.remainderRequests ??= []).push({ usage: r.usage, model })
        for (const [id, c] of pending) c.verdict = r.confirmations.find(e => e.id === id)?.verdict ?? 'missing'
        const u = r.usage
        rec.fixed_confirm = { status: 'succeeded', model, tokens: { input: u.input_tokens, output: u.output_tokens }, cost_usd: u.cost_usd ?? (u.attempts ? estimateAttemptsCost(u.attempts, model) : estimateCost({ input: u.input_tokens, output: u.output_tokens, cache_read: u.cache_read_input_tokens ?? 0, cache_write: u.cache_creation_input_tokens ?? 0 }, model)) }
      } catch (err: unknown) {
        const refused = err instanceof ContentFilterError
        if (refused) refuseCall(ctx, 'fixed_confirm', err, model)
        else {
          const spent = (err as { usage?: LLMUsage }).usage
          if (spent) { addUsage(ctx, spent); (ctx.remainderRequests ??= []).push({ usage: spent, model }) }
        }
        rec.fixed_confirm = { status: refused ? 'refused' : 'failed', model, tokens: null, cost_usd: null }
        console.warn(`  Fixed-claim confirmation ${refused ? 'declined by the content filter' : `failed (${(err as Error)?.message})`} - nothing is closed`)
        for (const [, c] of pending) c.verdict = 'missing'
      }
    }
    await this.widenClaims(ctx, reported)
    for (const [id, c] of this.claims) {
      const ok = c.verdict === 'confirmed'
      this.claimLog.set(id, { accepted: ok, reason: ok ? 'ok' : c.verdict === 'not_fixed' ? 'judge_not_fixed' : c.verdict === 'unsure' ? 'judge_unsure' : 'judge_missing', ...(c.evidenceFile ? { evidence_file: c.evidenceFile } : {}) })
      if (ok && isOpen(c.row)) {
        // The row layout has no evidence file field, so the file rides in the evidence text and older parsers still read it.
        const named = c.evidencePath ? `${c.evidencePath.split('/').pop()}: ` : ''
        Object.assign(c.row, { status: 'fixed', closed: n, evidence: `${named}${gutterless(c.evidence)}` })
        if (c.evidencePath) console.log(`  ${id} closed as fixed by a change in ${c.evidencePath.split('/').pop()}`)
      }
    }
    rec.fixed_claims = [...this.claimLog].map(([id, v]) => ({ id, ...v, ...this.widenMeta.get(id) }))
  }

  private noteWiden(row: Finding, slot: WidenSlot, status: WidenStatus, log = true, why?: string): void {
    this.widenMeta.set(row.id, { window: status === 'ok' ? 'since_found' : 'delta', widen: { status, ...(row.opened ? { found: row.opened } : {}), delta_reason: slot.reason } })
    if (log) console.log(`  Fixed claim ${row.id}: not in the delta (${slot.reason}) - since-found ${row.opened?.slice(0, 7) ?? 'unknown'}..${this.s!.head.slice(0, 7)} in ${row.file}: ${status}${why ? ` (${why})` : ''}`)
  }

  private widenGuard(row: Finding, slot: WidenSlot, bundled: boolean, deltaMap: ReturnType<typeof parseDeltaMap>): WidenStatus | undefined {
    if (!config.judge.model) return 'no_judge'
    if (bundled) return 'bundled'
    if (slot.cross) return 'cross_file'
    if (row.status === 'reopened') return 'reopened'
    if (!isOpen(row)) return 'not_open'
    const head = row.file ? mapLine(deltaMap, row.file, row.lines) : null
    if (!head || head.line === undefined) return 'ambiguous_map'
    if (isPathExcluded(row.file!, config.diffExcludePatterns) || isPathExcluded(head.file, config.diffExcludePatterns)) return 'excluded'
    if (!row.opened) return 'no_found_commit'
    if (row.opened === this.cs!.deltaBase) return 'same_window'
    if (!this.adapter.ancestorCommit) return 'unsupported'
    return undefined
  }

  // The last-push delta cannot show a fix that an earlier push made, so a rejected claim is re-gated on the found..head change.
  private async widenClaims(ctx: ReviewContext, reported: Reported): Promise<void> {
    const cs = this.cs!
    const rows = cs.findings.filter(f => this.widenable.has(f.id)).sort(byRank)
    if (rows.length === 0) return
    const rec = this.rec.compact!
    const stats = { eligible: rows.length, tried: 0, gate_ok: 0, confirmed: 0, capped: 0 }
    const deltaMap = parseDeltaMap(cs.deltaDiff)
    const bundled = !!ctx.bundleCount || this.sawBundle
    // A re-report names its file as the reviewer wrote it, and a judge-kept one may exist that the raw list lacks.
    const known = [...new Set([...(ctx.changedFiles ?? []).map(f => f.path), ...rows.flatMap(r => (r.file ? [r.file] : []))])]
    const seen = [...reported, ...(ctx.judgedFindings ?? [])].map(c => ({ title: c.title, ...(c.file ? { file: normalizePath(c.file, known) } : {}), ...(c.lines ? { lines: c.lines } : {}) }))
    const viable: Finding[] = []
    for (const row of rows) {
      const slot = this.widenable.get(row.id)!
      const early = this.widenGuard(row, slot, bundled, deltaMap)
      if (early) this.noteWiden(row, slot, early)
      else viable.push(row)
    }
    const ancestors = new Map<string, Promise<string | null>>()
    const sides = new Map<string, Promise<Side>>()
    const readRaw = (path: string, ref: string): Promise<string> => (this.adapter.getFileContentOptional ? this.adapter.getFileContentOptional(path, ref) : this.adapter.getFileContent(path, ref))
    const read = (path: string, ref: string): Promise<Side> => {
      const key = `${path}@${ref}`
      if (!sides.has(key)) sides.set(key, load(path, ref))
      return sides.get(key)!
    }
    const load = async (path: string, ref: string): Promise<Side> => {
      try {
        return { text: await readRaw(path, ref) }
      } catch (err: unknown) {
        if ((err as { response?: { status?: number } } | null)?.response?.status === 404) return 'missing'
        throw err
      }
    }
    const attempt = async (row: Finding, slot: WidenSlot): Promise<WidenStatus> => {
      const opened = row.opened!
      if (!ancestors.has(opened)) ancestors.set(opened, this.adapter.ancestorCommit!(opened, this.s!.head))
      const full = await ancestors.get(opened)!
      if (full === null) return 'found_unreachable'
      // The delta map comes from a three-dot diff, so a base a rebase dropped puts the head window on the wrong revision.
      const base = cs.deltaBase
      if (!ancestors.has(base)) ancestors.set(base, this.adapter.ancestorCommit!(base, this.s!.head))
      if ((await ancestors.get(base)!) === null) return 'base_unreachable'
      const headPath = mapLine(deltaMap, row.file!, row.lines)!.file
      const old = await read(row.file!, full)
      if (old === 'missing') return 'no_file_at_found'
      const cur = await read(headPath, this.s!.head)
      if (cur === 'missing') return 'no_file_at_head'
      if (old.text.length > MAX_SIDE_CHARS || cur.text.length > MAX_SIDE_CHARS) return 'too_large'
      if (old.text.includes('\0') || cur.text.includes('\0')) return 'binary'
      let patch: string
      try {
        patch = buildUnifiedFilePatch(row.file!, headPath, old.text, cur.text, undefined, PATCH_BOUND)
      } catch (err: unknown) {
        if (err instanceof PatchBoundError) return 'too_large'
        throw err
      }
      if (!patch) return 'g2'
      const checked = checkSinceFound({ deltaMap, row, evidence: slot.claim.evidence, patch, headPath, headContent: cur.text, candidates: seen })
      if (checked.status !== 'ok') return checked.status
      this.claims.set(row.id, { row, evidence: slot.claim.evidence, section: '', path: headPath })
      this.sinceFound.set(row.id, { row, evidence: slot.claim.evidence, found: opened, head: this.s!.head, excerpt: checked.excerpt!, code: checked.code! })
      return 'ok'
    }
    const startedAt = Date.now()
    const late: Finding[] = []
    for (const row of viable.slice(0, WIDEN_CAP)) {
      if (Date.now() - startedAt > WIDEN_DEADLINE_MS) {
        late.push(row)
        this.noteWiden(row, this.widenable.get(row.id)!, 'deadline', false)
        continue
      }
      stats.tried++
      let status: WidenStatus
      let why: string | undefined
      try {
        status = await attempt(row, this.widenable.get(row.id)!)
      } catch (err: unknown) {
        status = 'fetch_failed'
        why = String((err as Error)?.message ?? err).replace(/\s+/g, ' ').slice(0, 120)
      }
      this.noteWiden(row, this.widenable.get(row.id)!, status, true, why)
    }
    if (late.length > 0) console.log(`  Since-found re-check passed its ${WIDEN_DEADLINE_MS / 1000}s deadline: ${late.map(r => r.id).join(', ')} not checked`)
    const capped = viable.slice(WIDEN_CAP)
    stats.capped = capped.length
    for (const row of capped) this.noteWiden(row, this.widenable.get(row.id)!, 'capped', false)
    if (capped.length > 0) console.log(`  Since-found re-check capped at ${WIDEN_CAP}: ${capped.map(r => r.id).join(', ')} not checked`)
    const ids = [...this.sinceFound.keys()]
    stats.gate_ok = ids.length
    if (ids.length > 0) await this.confirmSinceFound(ctx, ids)
    stats.confirmed = ids.filter(id => this.claims.get(id)?.verdict === 'confirmed').length
    rec.fixed_widen = stats
  }

  private async confirmSinceFound(ctx: ReviewContext, ids: readonly string[]): Promise<void> {
    const rec = this.rec.compact!
    const model = config.judge.model
    const sections = splitDiffByFile(ctx.filteredDiff ?? '')
    const diff = [...new Set(ids.map(id => this.claims.get(id)!.path))].map(p => sections.get(p) ?? '').join('')
    try {
      const r = await runFixConfirm(config.llmApiKey, model, config.judge.maxRetries, config.anthropic.maxTokens, config.judge.effort, diff, { block: sinceFoundBlock(ids.map(id => this.sinceFound.get(id)!)), ids: [...ids] }, config.review.lineNumbers)
      addUsage(ctx, r.usage)
      ;(ctx.remainderRequests ??= []).push({ usage: r.usage, model })
      for (const id of ids) this.claims.get(id)!.verdict = r.confirmations.find(e => e.id === id)?.verdict ?? 'missing'
      rec.fixed_confirm_since_found = { status: 'succeeded', model, claims: ids.length, tokens: { input: r.usage.input_tokens, output: r.usage.output_tokens }, cost_usd: this.callCost(r.usage, model) }
    } catch (err: unknown) {
      const refused = err instanceof ContentFilterError
      if (refused) refuseCall(ctx, 'fixed_confirm_since_found', err, model)
      else {
        const spent = (err as { usage?: LLMUsage }).usage
        if (spent) { addUsage(ctx, spent); (ctx.remainderRequests ??= []).push({ usage: spent, model }) }
      }
      rec.fixed_confirm_since_found = { status: refused ? 'refused' : 'failed', model, claims: ids.length, tokens: null, cost_usd: null }
      console.warn(`  Since-found fixed-claim confirmation ${refused ? 'declined by the content filter' : `failed (${(err as Error)?.message})`} - nothing is closed`)
      for (const id of ids) this.claims.get(id)!.verdict = 'missing'
    }
  }

  private callCost(u: LLMUsage, model: string): number {
    return u.cost_usd ?? (u.attempts ? estimateAttemptsCost(u.attempts, model) : estimateCost({ input: u.input_tokens, output: u.output_tokens, cache_read: u.cache_read_input_tokens ?? 0, cache_write: u.cache_creation_input_tokens ?? 0 }, model))
  }

  // One call for all of them, priced into the run; a failure leaves no fix rather than a stale one.
  private async regenFixes(ctx: ReviewContext, ids: readonly string[]): Promise<void> {
    const rec = this.rec.compact!
    const model = config.judge.model
    if (!model) return
    const sections = splitDiffByFile(ctx.filteredDiff ?? '')
    const rows: Finding[] = []
    const files = new Map<string, { diff: string; context?: FileContext }>()
    let used = 0
    // Rows arrive in rank order, so the strongest findings take the budget and a row whose file does not fit is skipped.
    for (const f of this.cs!.findings.filter(r => ids.includes(r.id) && r.file).sort(byRank)) {
      if (rows.length >= REGEN_MAX_ROWS) break
      if (!files.has(f.file!)) {
        const diff = (sections.get(f.file!) ?? '').slice(0, REGEN_FILE_CHARS)
        const context = (ctx.fileContexts ?? []).find(c => c.path === f.file)
        const size = diff.length + (context ? Math.min(context.content.length, REGEN_FILE_CHARS) : 0)
        if (used + size > REGEN_TOTAL_CHARS) continue
        used += size
        files.set(f.file!, { diff, ...(context ? { context: { ...context, content: context.content.slice(0, REGEN_FILE_CHARS) } } : {}) })
      }
      rows.push(f)
    }
    if (rows.length === 0) return
    const diff = [...files.values()].map(v => v.diff).join('')
    const contexts = [...files.values()].flatMap(v => (v.context ? [v.context] : []))
    try {
      const r = await runFixRegen(config.llmApiKey, model, config.judge.maxRetries, config.anthropic.maxTokens, config.judge.effort, diff, contexts, { block: regenBlock(rows), ids: rows.map(f => f.id) }, config.review.lineNumbers)
      addUsage(ctx, r.usage)
      ;(ctx.remainderRequests ??= []).push({ usage: r.usage, model })
      let accepted = 0
      for (const p of r.proposals) {
        const row = rows.find(f => f.id === p.id)!
        const free = sanitizeBodyWithoutFix(p.bodyWithoutFix, row.body ?? '')
        const part = fixPart({ body: row.body ?? '', proposal: p.proposal, ...(free ? { bodyWithoutFix: free } : {}) })
        if (!part) continue
        row.fix = { code: part.code, free: part.body }
        accepted++
      }
      rec.fix_regen = { status: 'succeeded', model, requested: rows.length, accepted, tokens: { input: r.usage.input_tokens, output: r.usage.output_tokens }, cost_usd: this.callCost(r.usage, model) }
    } catch (err: unknown) {
      const refused = err instanceof ContentFilterError
      if (refused) refuseCall(ctx, 'fix_regen', err, model)
      else {
        const spent = (err as { usage?: LLMUsage }).usage
        if (spent) { addUsage(ctx, spent); (ctx.remainderRequests ??= []).push({ usage: spent, model }) }
      }
      rec.fix_regen = { status: refused ? 'refused' : 'failed', model, requested: rows.length, accepted: 0, tokens: null, cost_usd: null }
      console.warn(`  Fix regeneration ${refused ? 'declined by the content filter' : `failed (${(err as Error)?.message})`} - those findings keep no fix`)
    }
  }

  private async writeRunCompact(ctx: ReviewContext, deps: InlineDeps, src: RunSource): Promise<State> {
    const s = this.s!
    const cs = this.cs!
    const rec = this.rec.compact!
    const n = ctx.reviewNumber
    const mapper = createDeltaMapper(base => ctx.adapter.getCommitDiff(base, s.head), s.head12)
    const finds = cs.findings
    // Only a fix the push invalidated is regenerated; a row that never had one stays without until it is reported afresh.
    const hadFix = new Set<string>()
    if (cs.carry === 'delta') {
      // A fix was written for the old code, so it survives only while its file is absent from the delta.
      const touched = parseDeltaMap(cs.deltaDiff)
      for (const f of finds) if (f.fix && !(f.file && f.base === cs.deltaBase && !touched.has(f.file))) { hadFix.add(f.id); delete f.fix }
    }
    const mapped = await mapEntries(finds.map(entryOf), mapper)
    const paths = new Set((ctx.changedFiles ?? []).map(f => f.path))
    const closedNow = new Set<string>()

    for (const [i, f] of finds.entries()) {
      if (!isOpen(f) || !f.file) continue
      const delta = f.base && f.base !== s.head12 ? await mapper.delta(f.base) : null
      // A file the delta never touched may only be file context, so absence from the PR counts only when the delta touched it.
      if (delta?.get(f.file)?.deleted === true || (!!delta?.has(f.file) && mapped[i].loc.mapped && paths.size > 0 && !paths.has(mapped[i].loc.file))) {
        Object.assign(f, { status: 'removed', closed: n })
        closedNow.add(f.id)
      }
    }
    if (!src.compact?.noClaims) {
      const before = new Set(finds.filter(isClosed).map(f => f.id))
      await this.resolveClaims(ctx, n)
      for (const f of finds) if (isClosed(f) && !before.has(f.id)) closedNow.add(f.id)
    }

    const live = mapped.filter((_, i) => (isOpen(finds[i]) || finds[i].status === 'ignored') && !closedNow.has(finds[i].id))
    const back = mapped.filter((_, i) => isClosed(finds[i]) && finds[i].title !== undefined && !closedNow.has(finds[i].id))
    const plan = planRun(
      { findings: src.findings, entries: live, diff: '', nextK: Math.max(cs.ledger.ids, ...finds.map(f => f.k)) + 1, lowThreads: true },
      { anchors: false, cap: Infinity, twinsAsRows: true, closed: back },
    )
    this.rec.suppressed = { open_duplicate: plan.suppressed.open.length, resolved: plan.suppressed.resolved.length, in_run_duplicate: 0 }
    // A re-report of an open row brings a fresh fix; the fix-free text is drawn only above a rendered block, so a trimmed block keeps the full text.
    for (const { finding, id } of plan.suppressed.open) {
      const row = finds.find(f => f.id === id)
      if (row && isOpen(row) && finding.fix) Object.assign(row, { body: finding.body, fix: { code: finding.fix.code, free: finding.fix.body } })
    }
    const placed = (f: PlanFinding): Pick<Finding, 'severity' | 'title' | 'body' | 'file' | 'lines' | 'base' | 'fix'> => ({
      severity: f.severity, title: sanitizeTitle(f.title), body: f.body,
      ...(f.file ? { file: f.file, base: s.head12 } : {}), ...(rangeString(f.lines) ? { lines: rangeString(f.lines) } : {}),
      ...(f.fix ? { fix: { code: f.fix.code, free: f.fix.body } } : {}),
    })
    // Reopens join the open set first, so the cap check sees every row that already holds a slot.
    const reopened = new Set<string>()
    for (const { finding, id } of plan.reopen ?? []) {
      const row = finds.find(f => f.id === id)
      if (!row || reopened.has(id)) continue
      reopened.add(id)
      Object.assign(row, { status: 'reopened', closed: n, ...placed(finding) })
      delete row.evidence
      delete row.by
      if (!placed(finding).fix) delete row.fix
    }
    rec.reopened = reopened.size
    // plan.create is already severity-descending, so the strongest fresh findings get the free slots and the ids.
    const newIds = new Set<string>()
    let untrackedRun = 0
    let nextK = Math.max(cs.ledger.ids, ...finds.map(f => f.k)) + 1
    for (const root of plan.create) {
      if (nextK > MAX_FINDING_NUMBER) { untrackedRun++; continue }
      const open = finds.filter(isOpen).sort(byRank)
      if (open.length >= OPEN_CAP && SEV_RANK[root.finding.severity] <= SEV_RANK[open[OPEN_CAP - 1].severity]) { untrackedRun++; continue }
      const id = `F${nextK++}`
      newIds.add(id)
      const row = placed(root.finding)
      finds.push({ id, k: nextK - 1, found: n, status: 'open', ...row, ...(row.file ? { opened: s.head12 } : {}), ...(root.was ? { was: root.was } : {}) })
    }
    cs.untrackedRun = untrackedRun
    this.rec.raised_over_resolved = finds.filter(f => newIds.has(f.id) && f.was).length

    const replies = await this.replyPlan(ctx, mapper)
    // Rows in files the delta touched lost their fix at the carry gate, unless this run gave them a fresh one.
    const touchedByDelta = cs.carry === 'delta' ? parseDeltaMap(cs.deltaDiff) : undefined
    const lostAll = touchedByDelta ? finds.filter(isOpen).sort(byRank).slice(0, OPEN_CAP).filter(f => !f.fix && f.file && hadFix.has(f.id) && touchedByDelta.has(f.file) && !newIds.has(f.id) && !reopened.has(f.id)).map(f => f.id) : []
    // A row the reviewer calls fixed but nobody confirmed could be handed a fix that is already applied.
    const unconfirmed = lostAll.filter(id => { const c = this.claimLog.get(id); return !!c && !c.accepted && UNCONFIRMED_CLAIM.has(c.reason) })
    const lostFix = lostAll.filter(id => !unconfirmed.includes(id))
    if (unconfirmed.length > 0) {
      rec.regen_skipped = unconfirmed
      console.log(`  Fix regeneration skipped for ${unconfirmed.join(', ')}: reported fixed but not confirmed`)
    }
    for (const f of finds) {
      if (!f.file || !f.base || f.base === s.head12 || f.status === 'removed' || newIds.has(f.id) || reopened.has(f.id)) continue
      const m = await mapper.map(f.file, f.lines, f.base)
      if (!m) continue
      const lines = lineString(m)
      Object.assign(f, { file: m.file, base: s.head12 })
      if (lines) f.lines = lines
      else delete f.lines
    }

    if (config.judge.suggestedFixes && lostFix.length > 0) await this.regenFixes(ctx, lostFix)

    this.renders.clear()
    const res = await this.write(ctx, deps, {
      mode: 'review', nextN: s.state.n + 1, roots: [], rootText: () => '', answers: replies.answers, notes: replies.notes,
      buildSummary: (roots, state, created) => this.renderCompact(ctx, roots, state, { newIds, src, created }),
    })
    // The event follows the summary write so it never announces a review that did not land.
    await this.publishHistory(ctx, res)
    return this.settle(ctx, res)
  }

  private async publishHistory(ctx: ReviewContext, res: WriteResult): Promise<void> {
    const rec = this.rec.compact!
    if (this.history.mode !== 'events') {
      if (this.history.unsupported) rec.history_event = { mode: 'footer', status: 'unsupported' }
      return
    }
    const s = this.s!
    const target: 'timeline' | 'summary_reply' = config.vcsProvider === 'azure' ? 'timeline' : 'summary_reply'
    const base = { mode: 'events' as const, target }
    try {
      if (!ctx.dryRun && (!res.summaryRoot || res.summary === 'not_written' || !['written', 'write_uncertain'].includes(res.outcome))) {
        rec.history_event = { ...base, status: 'not_written' }
        return
      }
      const sel = s.reg.summary
      const summary = ctx.dryRun ? (sel.kind === 'found' ? { rootId: sel.comment.id, url: sel.comment.url } : { rootId: '', url: '(new summary)' }) : { rootId: res.summaryRoot!.id, url: res.summaryRoot!.url }
      const meta = ctx.dryRun ? [...this.renders.values()].pop() : this.renders.get(res.summaryRoot!.body)
      if (!meta) {
        console.warn('  History event not posted: no render matches the written summary')
        rec.history_event = { ...base, status: 'failed', reason: 'error' }
        return
      }
      const event = { n: meta.n, head: s.head, parts: wordCut(oneLine(meta.parts), 200), summary }
      try {
        // A failed lookup posts nothing: a missing event is better than a duplicate.
        const r = await this.adapter.postReviewEvent!(ctx.prId, event, { isAgent: ids => isTrusted(s.identity.ids, ids), dryRun: ctx.dryRun })
        const where = target === 'timeline' ? 'timeline thread' : 'reply'
        if (r.status !== 'dry_run') console.log(`  History event: review ${event.n} ${r.status === 'posted' ? 'posted as' : 'already posted as'} ${where} ${r.id}`)
        rec.history_event = { ...base, status: r.status, n: event.n, ...(r.id ? { id: r.id } : {}) }
      } catch (err: unknown) {
        const status = (err as { response?: { status?: number } } | null)?.response?.status
        const transport = !!(err as { isAxiosError?: boolean; code?: unknown } | null)?.isAxiosError || (err as { code?: unknown } | null)?.code !== undefined
        if (err instanceof ReviewEventLookupError) {
          console.warn(`  History event for review ${event.n} not posted: lookup failed (${err.message})`)
          rec.history_event = { ...base, status: 'failed', n: event.n, reason: 'lookup' }
        } else if (status !== undefined && status >= 400 && status < 500) {
          console.warn(`  History event for review ${event.n} not posted: refused (${status})`)
          rec.history_event = { ...base, status: 'failed', n: event.n, reason: 'refused' }
        } else if (status !== undefined || transport) {
          console.warn(`  History event for review ${event.n} outcome unknown, not resent`)
          rec.history_event = { ...base, status: 'uncertain', n: event.n }
        } else throw err
      }
    } catch (err: unknown) {
      console.warn(`  History event failed (${(err as Error)?.message})`)
      rec.history_event = { ...base, status: 'failed', reason: 'error' }
    }
  }

  private renderCompact(ctx: ReviewContext, roots: RootsResult, state: SummaryState, o: { newIds: ReadonlySet<string>; src?: RunSource; refresh?: boolean; created?: boolean }): string {
    const s = this.s!
    const cs = this.cs!
    const rec = this.rec.compact!
    const rows = cs.findings.map(f => ({ ...f }))
    // Comment ids may restart in a new root, so a recreated summary cannot keep the old thread's watermark.
    let seen = o.created ? 0 : cs.ledger.seen
    const decided = cs.decisions
    const posted = decided ? roots.postedAnswers?.find(p => p.through === decided.through) : undefined
    if (decided && posted) {
      for (const d of decided.applied) { const f = rows.find(x => x.id === d.id); if (f) applyDecision(f, d, s.completed) }
      // A recreated summary starts a new thread, where the old thread's answer id means nothing.
      if (!o.created) seen = Math.max(seen, Number(posted.commentId) || 0)
    }
    const n = ctx.reviewNumber
    const count = (pick: (f: Finding) => boolean): number => rows.filter(pick).length
    const text = (listed: number): string => [
      listed > 0 ? `${listed} new` : 'no new findings',
      ...([
        [count(f => f.status === 'reopened' && !f.by && f.closed === n), 'reopened'], [count(f => f.status === 'fixed' && f.closed === n), 'fixed'],
        [count(f => f.status === 'removed' && f.closed === n), 'code removed'], [count(f => f.status === 'ignored' && f.closed === n - 1), 'ignored by developers'],
        [count(isOpen), 'open'],
      ] as const).map(([c, what]) => (c > 0 ? `${c} ${what}` : '')),
    ].filter(Boolean).join(' · ')
    const helpMode = replyModeFor('compact', config.reply.mode)
    // Untracked findings have no identity, so a re-report replaces the old count (summing would count the same finding twice); a delta run that reports none keeps it.
    const untracked = o.refresh || o.src?.compact?.noClaims ? cs.untracked : cs.untrackedRun > 0 || !cs.delta ? cs.untrackedRun : cs.untracked
    // An empty fresh summary still wins over the carried one, so only an unset value falls back.
    const summary = config.review.compactSummary && !o.src?.notice ? o.src?.summary ?? cs.summary : undefined
    const composed = composeCompact({
      findings: rows, untracked, ledger: { ...cs.ledger, seen }, history: s.history, historyText: o.src?.compact?.label ?? text(o.newIds.size),
      head12: o.refresh ? cs.lastHead : s.head12, baseDefault: o.refresh ? cs.defaultBase : s.head12, retired: cs.retired, state, agentId: s.identity.agentId,
      ...(this.adapter.summaryFooter ? { footer: this.adapter.summaryFooter } : {}),
      ...(o.src?.notice ? { notice: true } : {}), ...(o.src?.declined ? { declined: true } : {}), ...(o.refresh ? { refresh: true } : {}),
      help: helpMode === 'off' ? false : helpMode,
      ...(config.judge.suggestedFixes ? { fixes: true } : {}),
      ...(summary ? { summary } : {}),
      ...(this.history.mode === 'events' ? { events: true as const } : {}), completed: s.completed,
    })
    // The event describes the body that landed; a later render can trim differently.
    if (composed.event && !o.refresh) this.renders.set(composed.body, composed.event)
    if (composed.summary) rec.summary = true
    else delete rec.summary
    if (composed.fixes) rec.fixes = { ...composed.fixes, rejected: cs.fixRejected }
    const trimmedNew = o.refresh ? 0 : composed.trim.retired.filter(id => o.newIds.has(id)).length
    // Cap-untracked findings are unlisted too but were never in newIds, so only trimmed ones come off `new`.
    rec.unlisted = o.refresh ? 0 : trimmedNew + cs.untrackedRun
    if (o.refresh || cs.untrackedRun === 0) delete rec.untracked_run
    else rec.untracked_run = cs.untrackedRun
    if (!o.refresh) rec.new = o.newIds.size - trimmedNew
    rec.cap = composed.cap
    rec.trim = composed.trim
    rec.rows = { open: rows.filter(isOpen).length, fixed: rows.filter(isClosed).length, ignored: rows.filter(f => f.status === 'ignored').length }
    if (rec.unlisted > 0) rec.ledger_full = true
    else delete rec.ledger_full
    if (cs.version === 1) rec.migrated = 'v1'
    this.rec.rows_collapsed = composed.collapsed
    return composed.body
  }

  private skipFor(ctx: ReviewContext, outcome: InlineOutcome, res: WriteResult): State {
    this.rec.outcome = outcome
    this.finished = true
    switch (outcome) {
      case 'concurrent_run':
        ctx.action = 'DEDUP_SKIP'
        ctx.skipReason = 'another run is writing to this PR; nothing more was written'
        break
      case 'head_moved_skip':
        ctx.action = 'SKIP'
        ctx.skipReason = `the PR head moved to ${res.headMovedAt ?? 'a newer commit'} before anything was written; nothing was posted`
        break
      case 'head_moved_partial':
        ctx.action = 'SKIP'
        ctx.skipReason = `the PR head moved to ${res.headMovedAt ?? 'a newer commit'} after some writes; the next run reviews the new head`
        break
      case 'head_check_failed':
        ctx.action = 'SKIP'
        ctx.skipReason = 'the PR head could not be confirmed; no further writes were made and the head was not recorded'
        break
      case 'identity_mismatch':
        ctx.action = 'SKIP'
        ctx.skipReason = 'a posted comment came back under a different author; no further writes'
        break
      case 'force_invalidate_failed':
        ctx.action = 'SKIP'
        ctx.skipReason = 'the forced run could not invalidate the completed head in the summary; nothing was written'
        break
      default:
        ctx.action = 'SKIP'
        ctx.skipReason = `inline write ended with ${outcome}`
    }
    return State.SKIP
  }
}
