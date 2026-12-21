// ---------------------------------------------------------------------------
// Review orchestration — state machine only
// ---------------------------------------------------------------------------

import { createHash } from 'crypto'
import { config } from '../config.js'
import { breadthPass } from './breadth-pass.js'
import { contextWindowFor } from '../llm/context-window.js'
import { takesSystemAfter, takesEffortAfter, baseModelId } from '../llm/model-id.js'
import { DeadlineAbortError, ContentFilterError, isSystemMessageRejection, sumAttempts, type LLMUsage, type LLMOptions } from '../llm/shared.js'
import { loadPrompt, type LoadedPrompt } from '../prompt/loader.js'
import { describeHttpError } from '../vcs/http-retry.js'
import { fetchContext } from '../context/fetcher.js'
import { runReview, runCommentResponse, runJudge, runBreadth, runLens, runSharedPass, findingsOutputSchema, sharedOutputSchema, sanitizeFirstPassSites, priorStatusAddon, type SiteDropReason, type SharedPrefix, type JudgeResult, type ConfirmInput } from './client.js'
import { buildShownSource } from './shown-anchors.js'
import { candidateId, isNumericLines, type JudgeOptions } from './judge-decisions.js'
import { SHOWN_LINE_CLAUSE, fileCoverage, prioritizeUntouched, breadthSystemPrompt, breadthBriefing, breadthOverlay, flaggedFiles, findingsInFiles, secondLookSystemPrompt, secondLookBriefing, secondLookOverlay, secondLookFilesBriefing, type LensStatus } from './breadth.js'
import { activeLenses, parseLensList, resolvePlacements, lensSystemPrompt, lensBriefing, lensOverlay, LENS_REGISTRY, type Lens } from './lenses.js'
import { intakeSection, placeAsFinding, makeRoute, finalizeContextSections, markSectionsPosted, addedByFile, type OpenAnchor } from './lens-sections.js'
import { judgeSection, sectionJudgeRequest } from './section-judge.js'
import { renderBlocks, type SectionBlock } from './section-render.js'
import { exceptionsOf } from '../prompt/exceptions.js'
import { splitDiffByFile } from './bundler.js'
import { defaultTokenEstimator } from './token-estimator.js'
import { normalizeFindingPath, parseLineRange, type FirstPassSite } from './findings-output.js'
import { filterDiff, countChangedLines, parseVerdictScore, isPathExcluded, scanTodos, isContextLengthError, shownLength } from './parsers.js'
import { spaceLists, buildReviewFooter, buildReplyFooter, stripPreviousFooter, stripDeltaStats, stripJudgeNotes, stripJenkinsMeta, stripPreamble, isNoChange, extractCommitHash, legacyCommitHash, countFindings, hasReplyFooter, renderReview, type PostedOpts, type ReviewFinding } from './formatter.js'
import { runBundledReview, addUsage, recordPassCall, refuseCall, inlineActive, inlineCompact } from './bundled.js'
import { CONTENT_FILTER_NOTICE, CONTENT_FILTER_SKIP_REASON, REPLY_DECLINED_TEXT, isContentFilterNotice, noteContentFilter } from './content-filter.js'
import { composeSuggestedFixes, COMMENT_BUDGET } from './suggested-fix.js'
import { orderPosted } from './posted-order.js'
import { postFindings, type PostedFindings } from './posted-findings.js'
import { hadFindings } from '../render/finding-format.js'
import { markupOf } from '../render/markup.js'
import { buildUsageRecord, logUsageRecord, getBuildCommit, getJobUrl, estimateAttemptsCost, noteResult } from './usage.js'
import { recordTokenCall, tokenSummaryLine } from './token-metrics.js'
import { ignoredCommentAuthor } from './trigger.js'
import { headMatches } from './checked-commit.js'
import { outsideSections, changedPrFiles, narrowDelta, readableDiff, sameHead, diffPaths } from './target-merge.js'
import { State } from './types.js'
import { adapterIsCompactOnly, continueInline, hasCompactSeam, isProbeCandidate, selectInlineEngine } from '../inline/engine.js'

// Supersede boundary: the latest review that isn't human-resolved (a resolved review is dismissed, so it must not bury an unanswered reply); falls back to the last review when all are resolved.
function supersedeBoundary<T extends { resolved?: boolean }>(reviews: T[]): T | undefined {
  const unresolved = reviews.filter(r => !r.resolved)
  const pool = unresolved.length > 0 ? unresolved : reviews
  return pool[pool.length - 1]
}

import type { EstimateBreakdown, ReviewContext, OutcomeSink, LensRun, TriggerInfo, PromptCacheLog, UncachedReason, StageUsage } from './types.js'
import { PrTooLargeError } from '../vcs/adapter.js'
import type { VCSAdapter, CommentReply } from '../vcs/adapter.js'
import { mentionVerdict, identityLine, logMention, logMentionSummary, hasMentionShapedId, type MentionObservation } from '../vcs/mention-filter.js'
import { replyModeFor } from './reply-mode.js'

// Reply flow only answers questions put to the agent. When enabled, drop replies a dev @-directed
// solely at someone else. Fail-safe: config off, no adapter capability, or any error keeps all.
async function dropRepliesDirectedElsewhere(ctx: ReviewContext, replies: CommentReply[]): Promise<CommentReply[]> {
  if (!config.reply.skipDirectedElsewhere || !ctx.adapter.filterAddressedToAgent || replies.length === 0) return replies
  try {
    const kept = await ctx.adapter.filterAddressedToAgent(replies, new Set())
    const dropped = replies.length - kept.length
    if (dropped > 0) console.log(`  Skipped ${dropped} reply(s) @-directed at someone else`)
    return kept
  } catch (err: unknown) {
    console.warn(`  Directed-reply filter failed (${(err as Error).message}) — keeping all replies`)
    return replies
  }
}

// Nested human-to-human discussion stays reviewer context; answering it would spend the reply budget on chatter.
function questionsForAgent(ctx: ReviewContext, replies: CommentReply[]): CommentReply[] {
  const mode = replyModeFor('classic', config.reply.mode)
  ctx.replyContext = undefined
  if (mode === 'off') return []
  if (mode === 'on') {
    const questions = replies.filter(r => !r.contextOnly)
    if (questions.length < replies.length) console.log(`  Skipped ${replies.length - questions.length} nested reply(s) to a human that don't @-mention the agent`)
    return questions
  }
  if (replies.length === 0) return []
  const warnOnce = (key: string, text: string): void => {
    if (!(ctx.replyModeWarned ??= new Set()).has(key)) console.warn(`  ${text}`)
    ctx.replyModeWarned.add(key)
  }
  if (!ctx.adapter.replyAgentIdentity) {
    ctx.replyIdentityIssue = 'unsupported'
    warnOnce('unsupported', `REPLY_MODE=mention is not supported for ${config.vcsProvider} classic replies yet - not answering this run`)
    return []
  }
  const who = ctx.adapter.replyAgentIdentity()
  if (!who) {
    ctx.replyIdentityIssue = 'unknown'
    warnOnce('unknown', 'REPLY_MODE=mention: the agent identity is unknown - not answering this run')
    return []
  }
  const syntax = ctx.adapter.mentionedIds ? (b: string) => ctx.adapter.mentionedIds!(b) : undefined
  if (who.ids.length > 0 && !syntax && !hasMentionShapedId(who.ids)) {
    warnOnce('shape', 'Classic replies: none of the agent ids looks like a mention id (24 hex or NNN:uuid); only a plain-text @name can address the agent')
  }
  const ids = new Set(who.ids)
  const names = new Set(who.names)
  logMention(identityLine(who.ids, who.names, config.review.inlineAgentAccountId ? 'AGENT_ACCOUNT_ID' : 'agent comment authors'))
  const observed: MentionObservation[] = []
  const questions = replies.filter(r => {
    const verdict = mentionVerdict(r.body, ids, names, syntax)
    observed.push({ scope: `classic reply to ${r.parentId}`, commentId: r.id, seq: 0, createdOn: r.createdOn, authorIds: r.authorId ? [r.authorId] : [], verdict })
    return verdict.matched
  })
  logMentionSummary(observed)
  const rest = replies.filter(r => !questions.includes(r))
  if (rest.length > 0) {
    console.log(`  Skipped ${rest.length} reply(s) that don't @-mention the agent (REPLY_MODE=mention)`)
    ctx.replyContext = rest
  }
  return questions
}

// The three dedup prefixes stay as they were; only the reason a reply was not answered varies.
export function noReplySkipReason(ctx: ReviewContext): string {
  const why = replyModeFor('classic', config.reply.mode) === 'off' ? 'replies are off (REPLY_MODE=off)'
    : ctx.replyIdentityIssue === 'unknown' ? 'REPLY_MODE=mention but the agent identity is unknown'
    : ctx.replyIdentityIssue === 'unsupported' ? `REPLY_MODE=mention is not supported for ${config.vcsProvider} classic replies yet`
    : 'no unanswered questions'
  const lead = ctx.dedupHit === 'checked_commit' ? 'head already checked by an earlier run'
    : ctx.dedupHit === 'target_merge' ? 'target branch merged in; PR diff unchanged since the last review'
    : 'no new commits'
  return `${lead}${why === 'no unanswered questions' ? ' and ' : '; '}${why}`
}

const agentRepliesAfter = (replies: CommentReply[], after: string): number => replies.filter(r => hasReplyFooter(r.body) && r.createdOn > after).length

// The CLI maps an empty --force to 'off', but review() is also called directly, so '' or an unknown mode must not count as forced.
const forced = (ctx: ReviewContext): boolean => ctx.force === 'clean' || ctx.force === 're-review'

// `source` itself stays unsuffixed because records and dashboards group on it.
const promptLabel = (p: LoadedPrompt): string => (p.lookupFailed ? `${p.source} (lookup failed)` : p.source)

// CI stores checked_commit from this, so only points where the head's reviewable content was really checked may set it.
function markHeadChecked(ctx: ReviewContext): void {
  if (forced(ctx) || ctx.dryRun || ctx.outcomeSink || ctx.bundleUncertain || ctx.deltaFetchFailed) return
  ctx.headChecked = true
}

// A rejection can be any value, even a prototype-less object, so describing it must never throw out of a fail-open path.
function errorText(err: unknown): string {
  try { return String((err as Error | undefined)?.message ?? err) } catch { return 'unknown error' }
}

// Null when a target merge left the PR diff unchanged; every failure keeps the full delta, so a review never depends on this check.
export async function narrowTargetMergeDelta(ctx: ReviewContext, base: string, head: string, delta: string): Promise<string | null> {
  const targetCommit = ctx.prInfo!.targetCommit
  if (!config.review.targetMergeCheck || !ctx.adapter.getPrDiffAt || !targetCommit) return delta
  const base12 = base.slice(0, 12)
  let at = base
  // Pinned, since the PR diff fetched by id may be another head's; unfiltered, since the exclude filter keys on a rename's old path and could hide a PR file the delta holds.
  const pinned = async (commit: string): Promise<string> => {
    at = commit
    const diff = await ctx.adapter.getPrDiffAt!(commit, targetCommit)
    if (!/^diff --git /m.test(diff)) throw new Error('empty diff')
    return diff
  }
  try {
    const outside = outsideSections(delta, (ctx.changedFiles ?? []).map(f => f.path))
    if (outside.length === 0) return delta
    console.log(`  Delta has ${outside.length} file(s) outside the PR diff — comparing the PR diff at ${base12} with the current one...`)
    const prev = await pinned(base)
    const curr = await pinned(head)
    if (![delta, prev, curr].every(readableDiff)) {
      console.warn('  Target merge check skipped: a diff section\'s paths could not be read unambiguously — keeping the full delta')
      return delta
    }
    if (outsideSections(delta, diffPaths(curr)).length === 0) {
      console.log(`  Target merge: every delta file is in the PR diff at ${head.slice(0, 12)} — keeping the full delta`)
      return delta
    }
    if (!sameHead(delta, curr)) {
      console.warn('  Target merge check skipped: the PR diff does not end at the same file versions as the delta — keeping the full delta')
      return delta
    }
    const { changed, baseChanged } = changedPrFiles(prev, curr)
    const narrowed = narrowDelta(delta, changed)
    if (narrowed.dropped.length === 0) return delta
    if (narrowed.kept.length === 0) {
      console.log(`  Target merge: PR diff unchanged since ${base12} (${narrowed.dropped.length} delta file(s) dropped) — checking for unanswered replies...`)
      return null
    }
    console.log(`  Target merge: delta narrowed to ${narrowed.kept.length} of ${narrowed.kept.length + narrowed.dropped.length} file(s): ${narrowed.kept.join(', ')}`)
    ctx.deltaBase = base
    if (narrowed.kept.every(k => baseChanged.has(k))) ctx.mergeNarrowed = true
    return narrowed.diff
  } catch (err: unknown) {
    console.warn(`  PR diff at ${at.slice(0, 12)} unavailable (${errorText(err)}) — keeping the full delta`)
    return delta
  }
}

// Only a merge straight on top of the reviewed commit may skip the confirmation; any other commit in the push could hold new work.
export async function headIsMergeOnReviewed(ctx: ReviewContext): Promise<boolean> {
  const head12 = ctx.prInfo!.sourceCommit.slice(0, 12)
  try {
    if (!ctx.adapter.getCommitParents) throw new Error('not supported')
    const parents = await ctx.adapter.getCommitParents(ctx.prInfo!.sourceCommit)
    return parents.length >= 2 && headMatches(ctx.deltaBase!, parents[0])
  } catch (err: unknown) {
    console.warn(`  Parents of ${head12} unavailable (${errorText(err)}) — posting as usual`)
    return false
  }
}

// Temporary signal: shows whether the footer-anchored hash ever differs from the old first-match reading on real PRs.
function warnOnHashDisagreement(prId: string, body: string, footerHash: string | null): void {
  const legacy = legacyCommitHash(body)
  if (legacy !== footerHash) console.warn(`  Footer commit ${footerHash} differs from legacy first match ${legacy} (PR ${prId})`)
}

// Also-affects rows exist only in findings.json, so production never asks for the field.
const hiBench = (ctx: ReviewContext): boolean => !!config.review.highImpact && !!ctx.outcomeSink

// Site rows exist only in findings.json, so production never asks for the field.
const fpSites = (ctx: ReviewContext): boolean => !!config.review.firstPassSites && !!ctx.outcomeSink

// Judge candidate ids of the first-pass findings a pass is briefed with, so a site maps back by id, never by position.
function firstPassIds(firstPass: readonly ReviewFinding[], briefed: readonly ReviewFinding[]): { tags: Map<ReviewFinding, string>; index: Map<string, number> } {
  const tags = new Map<ReviewFinding, string>()
  const index = new Map<string, number>()
  firstPass.forEach((f, i) => {
    if (!briefed.includes(f)) return
    tags.set(f, candidateId(i))
    index.set(candidateId(i), i)
  })
  return { tags, index }
}

function addFirstPassSites(ctx: ReviewContext, found: ReturnType<typeof sanitizeFirstPassSites>, via: FirstPassSite['via'], label: string): void {
  const all = ctx.firstPassSites ??= new Map()
  for (const [i, sites] of found.sites) all.set(i, [...(all.get(i) ?? []), ...sites])
  const named = [...found.sites.values()].flat()
  ;(ctx.firstPassSitesNamed ??= []).push(...named)
  const byPass = ctx.firstPassSitesDropped ??= {}
  const sum = byPass[via] ??= {}
  for (const [reason, n] of Object.entries(found.dropped) as Array<[SiteDropReason, number]>) sum[reason] = (sum[reason] ?? 0) + n
  const reasons = Object.entries(found.dropped).map(([r, n]) => `${r} ${n}`).join(', ')
  const dropped = Object.values(found.dropped).reduce((a, b) => a + b, 0)
  console.log(`  ${label} sites: ${named.length} place(s) for ${found.sites.size} first-pass finding(s), dropped ${dropped}${reasons ? ` (${reasons})` : ''}`)
}

// Benchmark-only: outside it OpenRouter extra passes are non-streaming with an unretried 600 s timeout, so a large cap could hang a review.
const extraPassMaxTokens = (ctx: ReviewContext): number => (ctx.outcomeSink && config.anthropic.extraPassMaxTokens) || config.anthropic.maxTokens

// An aborted stream's output count is a start-of-message snapshot, so only its input tokens count as spend; pass_calls shows null for the same reason.
function spentUsage<U extends { output_tokens: number; reasoning_tokens?: number }>(err: unknown, usage: U | undefined): U | undefined {
  const partial = usage && err instanceof DeadlineAbortError ? { ...usage, output_tokens: 0, reasoning_tokens: undefined } : usage
  const completed = err instanceof DeadlineAbortError ? err.completed : undefined
  return completed ? (partial ? sumAttempts(completed, partial as unknown as LLMUsage) as unknown as U : completed as unknown as U) : partial
}

const passStopAtSeconds = (): number => config.breadth.benchmarkDeadlineSeconds - config.breadth.judgeReserveSeconds

// Integer ms so limit_ms in the record is exact; undefined when no pass deadline applies (setting off, or not a benchmark run).
function passTimeLeftMs(ctx: ReviewContext): number | undefined {
  if (!config.breadth.passDeadline || !ctx.outcomeSink) return undefined
  return Math.floor(passStopAtSeconds() * 1000 - (Date.now() - ctx.startTime))
}

// A plain cleared timer rather than AbortSignal.timeout, so no timer outlives the call and fake timers can drive it.
async function withPassDeadline<T>(limitMs: number | undefined, call: (signal?: AbortSignal) => Promise<T>): Promise<T> {
  if (limitMs === undefined) return call()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), limitMs)
  try {
    return await call(controller.signal)
  } finally {
    clearTimeout(timer)
  }
}

const stageUsage = (u: LLMUsage): StageUsage => ({
  input_tokens: u.input_tokens, output_tokens: u.output_tokens, cost_usd: u.cost_usd,
  cache_read_input_tokens: u.cache_read_input_tokens ?? 0, cache_creation_input_tokens: u.cache_creation_input_tokens ?? 0,
  ...(u.attempts ? { attempts: u.attempts } : {}),
})

// A pass shares the cache only with the reviewer's exact model and effort strings: an effort change invalidates the cached messages.
function planPromptCache(ctx: ReviewContext): PromptCacheLog {
  const log: PromptCacheLog = { ttl: '5m', reviewer_marked: false, shared_stages: [], uncached: [] }
  const skip: UncachedReason | undefined = ctx.reviewNumber > 1 ? 'rereview' : !config.judge.model ? 'no_judge' : undefined
  if (skip) { log.uncached.push({ stage: 'review', reason: skip }); return log }
  const model = config.anthropic.model
  const effort = config.review.effort
  const passes = [
    ...(config.breadth.enabled ? [{ stage: 'breadth', ...breadthPass() }] : []),
    ...(config.review.secondLook ? [{ stage: 'second_look', model, effort }] : []),
    ...activeLenses(config.lenses).map(l => ({ stage: `lens:${l.name}`, model: config.lenses.model || model, effort: config.lenses.model ? '' : effort })),
  ]
  const supported = takesSystemAfter(model)
  // Gates whose outcome is already certain before the reviewer call; findings-dependent gates run later and can still waste the write.
  const reviewable = fileCoverage(ctx.filteredDiff!, []).reviewable.length
  const limits = [config.anthropic.maxInputTokens, contextWindowFor(model) - extraPassMaxTokens(ctx)].filter(n => n > 0)
  const overBudget = limits.length > 0 && ctx.estimatedInputTokens > Math.min(...limits)
  const late = (!!ctx.outcomeSink && (Date.now() - ctx.startTime) / 1000 > config.breadth.benchmarkDeadlineSeconds / 2) || (passTimeLeftMs(ctx) ?? 1) <= 0
  const gate = (stage: string): UncachedReason | undefined =>
    stage === 'breadth' && reviewable < config.breadth.minFiles ? 'skipped_small'
      : stage === 'breadth' && reviewable < config.breadth.minUntouched ? 'skipped_few_untouched'
        : stage === 'second_look' && reviewable === 0 ? 'skipped_no_findings'
          : overBudget ? 'skipped_budget' : late ? 'skipped_time' : undefined
  for (const p of passes) {
    const reason: UncachedReason | undefined = !supported ? 'unsupported_model' : p.model !== model ? 'model' : p.effort !== effort ? 'effort' : gate(p.stage)
    if (reason) log.uncached.push({ stage: p.stage, reason })
    else log.shared_stages.push(p.stage)
  }
  const reviewSkip: UncachedReason | undefined = !supported ? 'unsupported_model' : log.shared_stages.length === 0 ? 'no_shared_pass' : undefined
  if (reviewSkip) { log.uncached.unshift({ stage: 'review', reason: reviewSkip }); return log }
  log.reviewer_marked = true
  if (config.llmProvider === 'openrouter') log.session_id = createHash('sha256').update(`${ctx.repoSlug}:${ctx.prId}:${ctx.startTime}`).digest('hex').slice(0, 32)
  return log
}

function planPassEffort(log: PromptCacheLog): NonNullable<PromptCacheLog['pass_effort']> {
  const effort = config.review.cachedPassEffort
  const status = !log.reviewer_marked ? 'no_shared_pass' : !takesEffortAfter(config.anthropic.model) ? 'unsupported_model' : 'on'
  if (status !== 'on') console.log(`  Cached pass effort ${effort} not sent: ${status}`)
  else if (baseModelId(config.anthropic.model) === 'claude-sonnet-5-5') console.warn(`  CACHED_PASS_EFFORT=${effort} on Sonnet 5.5: a lowered cached-pass effort was measured to remove its reasoning entirely`)
  return { effort, status }
}

const sharedPrefix = (ctx: ReviewContext, stage: string): SharedPrefix | undefined =>
  ctx.cachePrefix && ctx.promptCache?.shared_stages.includes(stage) ? ctx.cachePrefix : undefined

const briefMessage = (err: unknown): string => String((err as Error).message ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)

type PassEffortExtra = Pick<LLMOptions, 'effortAfter' | 'keepEffort'>

const hasCallUsage = (x: unknown): boolean => typeof x === 'object' && x !== null && 'callUsage' in x

// The row shows the last request only; an undefined callUsage that exists means it reported none.
const callUsageOf = (x: { usage?: LLMUsage }): LLMUsage | undefined => (hasCallUsage(x) ? (x as { callUsage?: LLMUsage }).callUsage : x.usage)

// The effort a cached pass's row reports: what its last request sent, so the row stays honest after a fallback.
function passEffortSent(ctx: ReviewContext, prefix: SharedPrefix | undefined): string | undefined {
  const pe = ctx.promptCache?.pass_effort
  if (!config.review.cachedPassEffort || !pe || !prefix) return undefined
  return pe.status === 'on' ? pe.effort : pe.status.startsWith('rejected_400') ? config.review.effort || 'default' : undefined
}

// Totals take the aggregate in usage and the row takes callUsage, so a paid attempt is counted once.
async function carryPrior<T extends { usage: LLMUsage }>(prior: LLMUsage | undefined, run: () => Promise<T>): Promise<T & { callUsage?: LLMUsage }> {
  if (!prior) return run()
  try {
    const result = await run()
    return { ...result, usage: sumAttempts(prior, result.usage), callUsage: result.usage }
  } catch (err: unknown) {
    if (typeof err !== 'object' || err === null) throw err
    const own = (err as { usage?: LLMUsage }).usage
    const spent = spentUsage(err, own)
    throw Object.assign(err, { usage: spent ? sumAttempts(prior, spent) : prior, callUsage: own })
  }
}

// The effort message rides after the cached block, so the cache still reads; a 400 turns it off for the run and the shipped request is sent instead.
async function effortPass<T extends { usage: LLMUsage }>(ctx: ReviewContext, stage: string, limitMs: number | undefined, run: (extra?: PassEffortExtra) => Promise<T>): Promise<T & { callUsage?: LLMUsage }> {
  const pe = ctx.promptCache?.pass_effort
  const effort = config.review.cachedPassEffort
  if (!effort || !pe) return run()
  if (pe.status !== 'on') return pe.status.startsWith('rejected_400') ? run({ keepEffort: true }) : run()
  try {
    return await run({ effortAfter: effort, keepEffort: true })
  } catch (err: unknown) {
    if (!isSystemMessageRejection(err)) throw err
    recordPassCall(ctx, stage, extraPassMaxTokens(ctx), limitMs, (err as { usage?: LLMUsage }).usage, err, effort)
    pe.status = `rejected_400: ${briefMessage(err)}`
    console.warn(`  ${stage}: the per-message effort was rejected (${(err as Error).message}) — sending the shipped cached request; no later pass sends it`)
    return carryPrior((err as { usage?: LLMUsage }).usage, () => run({ keepEffort: true }))
  }
}

// The probes rejected the overlay-as-user-text layout, so a rejected system message falls back to today's uncached request, never to that.
async function cachedOrUncached<T extends { usage: LLMUsage }>(ctx: ReviewContext, stage: string, limitMs: number | undefined, cached: () => Promise<T>, uncached: () => Promise<T>): Promise<T> {
  try {
    return await cached()
  } catch (err: unknown) {
    if (!isSystemMessageRejection(err)) throw err
    const withEffort = !!config.review.cachedPassEffort
    const failed = err as { usage?: LLMUsage }
    recordPassCall(ctx, stage, extraPassMaxTokens(ctx), limitMs, withEffort ? callUsageOf(failed) : undefined, err, withEffort ? passEffortSent(ctx, ctx.cachePrefix) : undefined)
    // The same model would reject every later pass too, so the rest of the run sends today's requests without another 400 each.
    const log = ctx.promptCache!
    const at = log.shared_stages.indexOf(stage)
    const message = briefMessage(err)
    log.uncached.push({ stage, reason: `rejected_400: ${message}` }, ...log.shared_stages.slice(at + 1).map(s => ({ stage: s, reason: 'off_after_400' as const })))
    log.shared_stages = log.shared_stages.slice(0, at)
    ctx.cachePrefix = undefined
    console.warn(`  ${stage}: the cached request was rejected (${(err as Error).message}) — re-sending it uncached; the prompt cache is off for the rest of this run`)
    return withEffort ? carryPrior(failed.usage, uncached) : uncached()
  }
}

// From the stored prefix, not estimatedInputTokens, which still counts file contexts a diff-only retry dropped.
const cachedEstimate = (prefix: SharedPrefix, overlay: string, briefing: string): number =>
  defaultTokenEstimator.estimate(prefix.system.length + prefix.block.length + overlay.length + briefing.length)

// The stage is entered only with at least one known lens, so a lens-off run never reaches it.
function stageAfterSecondLook(): State {
  if (!config.lenses.enabled) return State.JUDGE_REVIEW
  const { lenses, unknown } = parseLensList(config.lenses.list)
  if (unknown.length) console.warn(`  Ignoring unknown lens name(s): ${unknown.join(', ')}`)
  if (!lenses.length) return State.JUDGE_REVIEW
  const { placements, warnings } = resolvePlacements(config.lenses)
  for (const w of warnings) console.warn(`  ${w}`)
  console.log(`  Lens placement: ${[...placements].map(([n, p]) => `${n}=${p}`).join(', ')}`)
  return State.LENS_REVIEW
}

// Findings-lens candidates on a re-review are kept only where the delta added code; one with no numeric line cannot be placed, so it passes.
function gateToDelta(findings: readonly ReviewFinding[], deltaDiff: string, paths: readonly string[]): { kept: ReviewFinding[]; outside: number } {
  const added = addedByFile(deltaDiff)
  const kept = findings.filter(f => {
    const range = parseLineRange(f.lines)
    if (!f.file || !range || !isNumericLines(f.lines)) return true
    const lines = added.get(normalizeFindingPath(f.file, paths))
    if (!lines) return false
    for (let n = range.start; n <= range.end; n++) if (lines.has(n)) return true
    return false
  })
  return { kept, outside: findings.length - kept.length }
}

type LensHistory = NonNullable<Parameters<typeof runLens>[14]>

// The re-review message the reviewer itself saw; undefined on a first review, so those requests stay byte-identical.
function lensHistory(ctx: ReviewContext): LensHistory | undefined {
  if (ctx.reviewNumber <= 1) return undefined
  return { previousReviews: ctx.previousReviews ?? [], developerReplies: ctx.replies ?? [], changesSinceLastReview: ctx.deltaDiff ?? '', ...(ctx.inline?.prior ? { priorBlock: ctx.inline.prior.block } : {}) }
}

const SECTION_JUDGE_STATUS_FAILED = new Set(['failed', 'refused', 'aborted_time'])

// A section lens never reaches the main judge: its places are validated here and only a kept place can be posted.
async function sectionStage(ctx: ReviewContext, lens: Lens, run: LensRun, found: readonly ReviewFinding[], budget: number): Promise<void> {
  const deltaScope = ctx.reviewNumber > 1 && !inlineActive(ctx) && !!ctx.deltaDiff
  const intake = intakeSection(lens, found, { filteredDiff: ctx.filteredDiff!, fileContexts: ctx.fileContexts ?? [], ...(deltaScope ? { deltaDiff: ctx.deltaDiff } : {}) })
  run.intake = { received: intake.received, places: intake.places.length, dropped: intake.dropped }
  const places = intake.places
  console.log(`  Lens ${lens.name}: ${found.length} candidate(s) -> ${places.length} place(s) after intake`)
  if (places.length === 0) { run.places = []; run.sectionOk = true; return }

  const judgeModel = config.judge.model
  const stage = `lens_judge:${lens.name}`
  const args = {
    apiKey: config.llmApiKey, model: judgeModel, maxRetries: config.judge.maxRetries, maxTokens: config.anthropic.maxTokens, effort: config.judge.effort,
    lens, places, diff: ctx.filteredDiff!, fileContexts: ctx.fileContexts ?? [], lineNumbers: config.review.lineNumbers, exceptions: exceptionsOf(ctx.prompt),
  }
  const skipped = (status: 'skipped_budget' | 'skipped_time'): void => {
    run.judgeLog = { status, model: judgeModel, prompt_hash: null, tokens: null, cost_usd: null, decisions: [] }
  }
  const req = sectionJudgeRequest(args)
  const estimate = defaultTokenEstimator.estimate(req.system.length + req.user.length)
  if (estimate > budget) {
    skipped('skipped_budget')
    console.log(`  Section judge for ${lens.name} skipped: ~${estimate.toLocaleString()} tokens exceeds the budget (${budget.toLocaleString()})`)
    return
  }
  const limitMs = passTimeLeftMs(ctx)
  if (limitMs !== undefined && limitMs <= 0) {
    skipped('skipped_time')
    console.log(`  Section judge for ${lens.name} skipped: no time left before the ${passStopAtSeconds()}s pass deadline`)
    return
  }

  const outcome = await withPassDeadline(limitMs, signal => judgeSection(signal ? { ...args, signal } : args))
  const usages: LLMUsage[] = []
  for (const at of outcome.attempts) {
    const err = at.error as (Error & { usage?: LLMUsage }) | undefined
    if (err instanceof ContentFilterError) {
      recordPassCall(ctx, stage, config.anthropic.maxTokens, limitMs, err.usage, err)
      refuseCall(ctx, stage, err, judgeModel)
      if (err.usage) usages.push(err.usage)
      continue
    }
    const used = err ? spentUsage(err, err.usage) : at.usage
    if (used) {
      addUsage(ctx, used)
      ;(ctx.remainderRequests ??= []).push({ usage: stageUsage(used), model: judgeModel })
      usages.push(used)
    }
    recordPassCall(ctx, stage, config.anthropic.maxTokens, limitMs, used, err)
  }
  const cache = !!config.review.promptCache
  const sum = (pick: (u: LLMUsage) => number | undefined): number => usages.reduce((n, u) => n + (pick(u) ?? 0), 0)
  run.judgeLog = {
    status: outcome.status, model: judgeModel, prompt_hash: outcome.promptHash,
    tokens: usages.length ? { input: sum(u => u.input_tokens), output: sum(u => u.output_tokens), ...(cache ? { cache_read: sum(u => u.cache_read_input_tokens), cache_write: sum(u => u.cache_creation_input_tokens) } : {}) } : null,
    cost_usd: usages.length ? estimateAttemptsCost(usages, judgeModel, true) : null,
    anomalies: outcome.anomalies, ...(outcome.sanity ? { sanity: outcome.sanity } : {}), decisions: outcome.decisions,
  }
  if (SECTION_JUDGE_STATUS_FAILED.has(outcome.status)) {
    console.warn(`  Section judge for ${lens.name} ${outcome.status} - no section this run`)
    return
  }
  places.forEach((p, i) => { p.score = outcome.decisions[i]?.score })
  run.places = outcome.kept.map(i => places[i])
  run.sectionOk = true
  console.log(`  Section judge for ${lens.name}: kept ${run.places.length} of ${places.length} place(s)`)
}

// Only kept places of a lens that absorbs LOWs can move a finding, and never under the benchmark, so findings.json never depends on a section lens.
function sectionRouting(ctx: ReviewContext): { route: NonNullable<JudgeOptions['route']>; commit: () => void } | undefined {
  if (ctx.outcomeSink) return undefined
  const sections = (ctx.lensRuns ?? []).flatMap(r => {
    const def = LENS_REGISTRY[r.name]?.section
    return r.placement === 'section' && r.sectionOk && r.places?.length && def?.absorbLow ? [{ def, places: r.places }] : []
  })
  if (!sections.length) return undefined
  const open: readonly OpenAnchor[] = inlineActive(ctx) ? ctx.inline?.openAnchors ?? [] : []
  const { route, absorbed } = makeRoute(sections, open, (ctx.changedFiles ?? []).map(f => f.path))
  const commit = (): void => {
    for (const [place, n] of absorbed()) {
      place.absorbed = true
      const run = (ctx.lensRuns ?? []).find(r => r.name === place.lens)
      if (run) run.absorbedLow = (run.absorbedLow ?? 0) + n
    }
  }
  return { route, commit }
}

function applyJudgeResult(ctx: ReviewContext, result: JudgeResult): void {
  ctx.reviewText = result.text
  ctx.judgeScores = result.scores
  ctx.judgePromptHash = result.promptHash
  ctx.judgeDecisions = result.decisions
  ctx.judgeAnomalies = result.anomalies
  if (result.sanity) ctx.judgeSanity = result.sanity
  if (result.retryRefusal) noteContentFilter(ctx, 'judge', result.retryRefusal)
  ctx.judgedFindings = result.kept
  if (result.render) ctx.renderJudged = result.render
  if (result.proposalsDropped) ctx.proposalsDropped = result.proposalsDropped
  if (result.notes) {
    console.log(`  Judge notes (not posted): ${result.notes}`)
  }
  const a = result.anomalies
  if (a && (a.unknown_ids || a.undecided || a.duplicate_ids || a.drop_without_evidence)) {
    console.warn(`  Judge anomalies: unknown_ids ${a.unknown_ids}, undecided ${a.undecided}, duplicate_ids ${a.duplicate_ids}, drop_without_evidence ${a.drop_without_evidence}`)
  }
  if (result.scores?.length) {
    console.log(`  Judge finding scores: ${result.scores.map(s => `${s.severity} ${s.score}/10`).join(', ')}`)
  }
  ctx.judgeUsage = stageUsage(result.usage)
  addUsage(ctx, result.usage)
  ctx.judgeStatus = 'succeeded'
  recordPassCall(ctx, 'judge', config.anthropic.maxTokens, undefined, result.usage)
}

const finalizeRunSections = (ctx: ReviewContext, posted: boolean): SectionBlock[] => finalizeContextSections(ctx, inlineActive(ctx) ? ctx.inline?.openAnchors ?? [] : [], posted)

import type { UsageRecord } from './usage.js'
export type { UsageRecord } from './usage.js'

// ---------------------------------------------------------------------------
// State transitions
// ---------------------------------------------------------------------------

async function transition(state: State, ctx: ReviewContext): Promise<State> {
  switch (state) {

    case State.CHECK_TRIGGER: {
      if (!ctx.trigger) return State.FETCH_PR_INFO
      const { event, commentAuthor, kind } = ctx.trigger
      const ignoreList = config.trigger.ignoreCommentAuthors
      console.log(`Trigger: ${event || 'unknown event'}${commentAuthor ? ` by ${commentAuthor}` : ''}${kind ? ` (event kind: ${kind})` : ''}`)
      if (commentAuthor && !event && !kind && ignoreList.length) console.warn('  Comment author given without an event - IGNORE_COMMENT_AUTHORS not applied (every PR event carries an actor)')
      if (!ignoredCommentAuthor(ctx.trigger, ignoreList)) return State.FETCH_PR_INFO
      if (forced(ctx)) {
        console.log(`  ${commentAuthor} matches IGNORE_COMMENT_AUTHORS - running anyway (--force)`)
        return State.FETCH_PR_INFO
      }
      ctx.action = 'SKIP'
      ctx.skipReason = `${event || 'comment event'} by "${commentAuthor}" matches IGNORE_COMMENT_AUTHORS`
      return State.SKIP
    }

    case State.FETCH_PR_INFO: {
      console.log('Fetching PR info...')
      ctx.prInfo = await ctx.adapter.getPullRequestInfo(ctx.prId)
      console.log(`  "${ctx.prInfo.title}" (${ctx.prInfo.sourceBranch} → ${ctx.prInfo.targetBranch})`)
      return State.CHECK_BRANCHES
    }

    case State.CHECK_BRANCHES: {
      const src = ctx.prInfo!.sourceBranch
      const tgt = ctx.prInfo!.targetBranch
      const matchesPattern = (branch: string, patterns: string[]) =>
        patterns.some(p => p.includes('*')
          ? new RegExp('^' + p.replace(/\*/g, '.*') + '$').test(branch)
          : p === branch)

      if (config.skipSourceBranches.length > 0 && matchesPattern(src, config.skipSourceBranches)) {
        ctx.action = 'SKIP'
        ctx.skipReason = `source branch "${src}" matches SKIP_SOURCE_BRANCHES`
        return State.SKIP
      }
      if (config.skipTargetBranches.length > 0 && matchesPattern(tgt, config.skipTargetBranches)) {
        if (config.onlyTargetBranches.length > 0 && matchesPattern(tgt, config.onlyTargetBranches)) {
          console.warn(`  "${tgt}" is in both SKIP_TARGET_BRANCHES and ONLY_TARGET_BRANCHES - the skip list wins; set SKIP_TARGET_BRANCHES= to review it`)
        }
        ctx.action = 'SKIP'
        ctx.skipReason = `target branch "${tgt}" matches SKIP_TARGET_BRANCHES`
        return State.SKIP
      }
      if (config.onlyTargetBranches.length > 0 && !matchesPattern(tgt, config.onlyTargetBranches)) {
        ctx.action = 'SKIP'
        ctx.skipReason = `target branch "${tgt}" is not in ONLY_TARGET_BRANCHES (${config.onlyTargetBranches.join(',')})`
        return State.SKIP
      }
      return State.FETCH_DIFF
    }

    case State.FETCH_DIFF: {
      console.log('Fetching diff...')
      try {
        ctx.diff = await ctx.adapter.getDiff(ctx.prId)
      } catch (err: unknown) {
        // A PR too large to fetch completely is a deterministic SKIP (no Claude call), not an ERROR that reddens CI.
        if (err instanceof PrTooLargeError) {
          ctx.action = 'SKIP'
          ctx.skipReason = err.message
          return State.SKIP
        }
        throw err
      }

      console.log('Fetching changed files...')
      ctx.changedFiles = await ctx.adapter.getChangedFiles(ctx.prId)
      ctx.lineCount = countChangedLines(ctx.diff)

      const { filtered, removedCount } = filterDiff(ctx.diff, config.diffExcludePatterns)
      ctx.filteredDiff = filtered
      if (removedCount > 0) {
        console.log(`  Filtered ${removedCount} file(s) from diff (${config.diffExcludePatterns.join(', ')})`)
      }

      // Thresholds apply to reviewable content only — excluded files don't count
      ctx.reviewableLineCount = countChangedLines(filtered)
      ctx.reviewableFileCount = ctx.changedFiles.filter(f => !isPathExcluded(f.path, config.diffExcludePatterns)).length

      console.log(`  ${ctx.changedFiles.length} changed file(s), ${ctx.reviewableFileCount} reviewable`)
      console.log(`  ${ctx.lineCount} changed line(s), ${ctx.reviewableLineCount} reviewable`)

      if (ctx.reviewableLineCount === 0) {
        ctx.action = 'SKIP'
        ctx.skipReason = 'no reviewable changes after exclusions'
        return State.SKIP
      }
      return State.CHECK_THRESHOLDS
    }

    case State.CHECK_THRESHOLDS: {
      const { minChangedFiles, maxChangedFiles, minChangedLines, maxChangedLines } = config.thresholds
      const fileCount = ctx.reviewableFileCount!
      const lineCount = ctx.reviewableLineCount!

      if (minChangedFiles > 0 && fileCount < minChangedFiles) {
        ctx.action = 'SKIP'
        ctx.skipReason = `PR has ${fileCount} reviewable file(s), minimum is ${minChangedFiles}`
        return State.SKIP
      }
      // With bundling on, size is governed by the input budget and MAX_BUNDLES, not these caps.
      const bundling = config.review.bundledReview
      if (!bundling && maxChangedFiles > 0 && fileCount > maxChangedFiles) {
        ctx.action = 'SKIP'
        ctx.skipReason = `PR has ${fileCount} reviewable file(s), maximum is ${maxChangedFiles}`
        return State.SKIP
      }
      if (minChangedLines > 0 && lineCount < minChangedLines) {
        ctx.action = 'SKIP'
        ctx.skipReason = `PR has ${lineCount} reviewable line(s), minimum is ${minChangedLines}`
        return State.SKIP
      }
      if (!bundling && maxChangedLines > 0 && lineCount > maxChangedLines) {
        ctx.action = 'SKIP'
        ctx.skipReason = `PR has ${lineCount} reviewable line(s), maximum is ${maxChangedLines}`
        return State.SKIP
      }
      return State.CHECK_PREVIOUS_REVIEWS
    }

    case State.CHECK_PREVIOUS_REVIEWS: {
      if (ctx.force === 'clean') {
        console.log('Skipping previous review check (--force clean)')
        ctx.previousReviews = []
        ctx.reviewNumber = 1
        return State.LOAD_PROMPT
      }
      console.log('Checking for previous reviews...')
      // The listing this call already makes carries the probe, so a classic run costs no extra request.
      let candidate = false
      const probing = ctx.inline === undefined && !ctx.outcomeSink && hasCompactSeam(ctx.adapter)
      const compactOnly = probing && adapterIsCompactOnly(ctx.adapter)
      const fetched = ctx.probedReviews ?? (probing
        ? await ctx.adapter.getPreviousReviewComments(ctx.prId, root => { if (isProbeCandidate(root, compactOnly)) candidate = true })
        : await ctx.adapter.getPreviousReviewComments(ctx.prId))
      ctx.probedReviews = undefined
      if (candidate) {
        const engine = continueInline(ctx.adapter, config.review.inlineReviews ? 'view_setting' : 'flag_off')
        if (engine) {
          console.log('  Found an inline summary - letting the inline engine decide whether the agent owns it')
          ctx.inline = engine
          ctx.probedReviews = fetched
          return State.CHECK_PREVIOUS_REVIEWS
        }
      }
      // A notice carries the review footer so the head dedups, but it is not a review: delta, replies and numbering must never build on it.
      ctx.previousReviews = fetched.filter(r => !isContentFilterNotice(r.body))
      const noticeHead = ctx.prInfo!.sourceCommit.slice(0, 12)
      if (!forced(ctx) && fetched.some(r => isContentFilterNotice(r.body) && extractCommitHash(r.body) === noticeHead)) {
        console.log(`  A content-filter notice was already posted for ${noticeHead} — not posting another`)
        markHeadChecked(ctx)
        ctx.reviewNumber = ctx.previousReviews.length
        if (ctx.previousReviews.length > 0) return State.CHECK_REPLIES
        ctx.action = 'DEDUP_SKIP'
        ctx.skipReason = 'content-filter notice already posted for this commit'
        return State.SKIP
      }

      if (ctx.previousReviews.length > 0) {
        console.log(`  Found ${ctx.previousReviews.length} previous review(s) — will produce delta review`)

        const lastReview = ctx.previousReviews[ctx.previousReviews.length - 1]
        const commitHash = extractCommitHash(lastReview.body)
        warnOnHashDisagreement(ctx.prId, lastReview.body, commitHash)

        if (ctx.force === 're-review') {
          console.log('  Bypassing dedup check (--force re-review) — will re-review with full context')
        } else {
          if (commitHash && commitHash === ctx.prInfo!.sourceCommit.slice(0, 12)) {
            console.log(`  Source commit ${ctx.prInfo!.sourceCommit.slice(0, 12)} already reviewed — checking for unanswered replies...`)
            markHeadChecked(ctx)
            ctx.reviewNumber = ctx.previousReviews.length
            return State.CHECK_REPLIES
          }

          if (ctx.checkedCommit) {
            const head12 = ctx.prInfo!.sourceCommit.slice(0, 12)
            if (headMatches(ctx.checkedCommit, ctx.prInfo!.sourceCommit)) {
              console.log(`  Source commit ${head12} already checked by an earlier run (checked commit) — checking for unanswered replies...`)
              ctx.dedupHit = 'checked_commit'
              markHeadChecked(ctx)
              ctx.reviewNumber = ctx.previousReviews.length
              return State.CHECK_REPLIES
            }
            console.log(`  Checked commit ${ctx.checkedCommit.slice(0, 12)} is not the current head ${head12} — ignoring it`)
          }

          // Delta diff check: fetch only the changes since the last reviewed commit
          if (commitHash) {
            console.log(`  Fetching delta diff (${commitHash}..${ctx.prInfo!.sourceCommit.slice(0, 12)})...`)
            try {
              const deltaDiff = await ctx.adapter.getCommitDiff(commitHash, ctx.prInfo!.sourceCommit)
              const { filtered, removedCount } = filterDiff(deltaDiff, config.diffExcludePatterns)
              const deltaLines = countChangedLines(filtered)
              console.log(`  Delta: ${countChangedLines(deltaDiff)} lines total, ${removedCount} file(s) filtered, ${deltaLines} lines remain`)
              if (deltaLines === 0) {
                console.log('  No reviewable changes in delta — checking for unanswered replies...')
                markHeadChecked(ctx)
                ctx.reviewNumber = ctx.previousReviews!.length
                return State.CHECK_REPLIES
              }
              const delta = await narrowTargetMergeDelta(ctx, commitHash, ctx.prInfo!.sourceCommit, filtered)
              if (delta === null) {
                ctx.dedupHit = 'target_merge'
                markHeadChecked(ctx)
                ctx.reviewNumber = ctx.previousReviews!.length
                return State.CHECK_REPLIES
              }
              ctx.deltaDiff = delta   // feed the exact changes-since-last-review to the reviewer
            } catch (err: unknown) {
              console.log(`  Delta diff fetch failed (${(err as Error).message}) — falling back to full PR diff`)
              // The fallback review was told to report only new findings but cannot see what is new.
              ctx.deltaFetchFailed = true
            }
          }
        }

        const reviewIds = ctx.previousReviews.map(r => r.id)
        const { replies: discussion } = await ctx.adapter.getRepliesToReviewComments(ctx.prId, reviewIds, true)
        if (discussion.length > 0) {
          ctx.replies = discussion
          console.log(`  Found ${discussion.length} discussion comment(s) (dev replies + agent replies) — will include in review context`)
        }
      } else {
        console.log('  No previous reviews — first review for this PR')
      }

      ctx.reviewNumber = (ctx.previousReviews?.length ?? 0) + 1
      return State.LOAD_PROMPT
    }

    case State.CHECK_REPLIES: {
      if (replyModeFor('classic', config.reply.mode) === 'off') {
        ctx.replies = []
        if (ctx.action !== 'NO_CHANGE') {
          ctx.action = 'DEDUP_SKIP'
          ctx.skipReason = noReplySkipReason(ctx)
        }
        return State.SKIP
      }
      const reviewIds = ctx.previousReviews!.map(r => r.id)
      const { replies, agentReplyCount } = await ctx.adapter.getRepliesToReviewComments(ctx.prId, reviewIds)

      // A new review supersedes the prior thread; resolved reviews don't count as the boundary.
      const latestReviewDate = supersedeBoundary(ctx.previousReviews!)!.createdOn
      ctx.replies = replies.filter(r => r.createdOn > latestReviewDate)
      if (ctx.replies.length < replies.length) {
        console.log(`  Filtered ${replies.length - ctx.replies.length} reply(s) older than latest review (${latestReviewDate})`)
      }

      // Before the reply-limit check: all-directed-elsewhere becomes the normal "no unanswered questions" skip.
      ctx.replies = await dropRepliesDirectedElsewhere(ctx, questionsForAgent(ctx, ctx.replies))

      if (ctx.replies.length > 0) {
        let used = agentReplyCount
        let perReview = false
        if (config.reply.limitPerReview && config.reply.maxComments > 0) {
          // A failed count must not turn a finished run into an error; the PR-wide count is the stricter stand-in.
          try {
            const { replies: discussion } = await ctx.adapter.getRepliesToReviewComments(ctx.prId, reviewIds, true)
            used = agentRepliesAfter(discussion, latestReviewDate)
            perReview = true
          } catch (err: unknown) {
            console.warn(`  Per-review reply count unavailable (${errorText(err)}) - using the PR-wide count, no limit note`)
          }
        }
        if (config.reply.maxComments > 0 && used >= config.reply.maxComments) {
          console.log(`  Found ${ctx.replies.length} unanswered reply(s), but agent already posted ${used}/${config.reply.maxComments} replies — skipping`)
          // A review that ran upstream keeps its NO_CHANGE label; relabelling it a dedup hid a paid run.
          if (ctx.action !== 'NO_CHANGE') {
            ctx.action = 'DEDUP_SKIP'
            ctx.skipReason = `reply limit reached (${used}/${config.reply.maxComments})`
          }
          return perReview && used === config.reply.maxComments ? State.POST_REPLY_LIMIT_NOTE : State.SKIP
        }
        console.log(`  Found ${ctx.replies.length} unanswered reply(s) — responding... (${used}/${config.reply.maxComments || '∞'} replies used)`)
        return State.RESPOND_TO_REPLIES
      }

      // Preserve a NO_CHANGE set upstream (a re-review fell through to here); only label the pure
      // dedup path, where no action was set yet.
      if (ctx.action !== 'NO_CHANGE') {
        ctx.action = 'DEDUP_SKIP'
        ctx.skipReason = noReplySkipReason(ctx)
      }
      return State.SKIP
    }

    case State.POST_REPLY_LIMIT_NOTE: {
      const replyModel = config.reply.model || config.anthropic.model
      const note = `Reply limit of ${config.reply.maxComments} reached for this review. New questions will be answered under the next review.` + buildReplyFooter(config.agentIdentity, replyModel, getJobUrl())
      ctx.replyLimitNote = true
      if (ctx.dryRun) {
        console.log('\n=== DRY RUN — Reply limit note (not posted) ===\n')
        console.log(note)
        console.log('\n=== End of note ===\n')
        return State.SKIP
      }
      try {
        await ctx.adapter.postReply(ctx.prId, ctx.replies![ctx.replies!.length - 1].parentId, note)
        console.log('  Reply limit note posted.')
      } catch (err: unknown) {
        ctx.replyLimitNote = undefined
        console.warn(`  Reply limit note not posted (${errorText(err)})`)
      }
      return State.SKIP
    }

    case State.RESPOND_TO_REPLIES: {
      const lastReview = ctx.previousReviews![ctx.previousReviews!.length - 1]
      const replyModel = config.reply.model || config.anthropic.model
      let result: Awaited<ReturnType<typeof runCommentResponse>>
      try {
        result = await runCommentResponse(
          config.llmApiKey,
          replyModel,
          config.anthropic.maxRetries,
          ctx.filteredDiff!,
          lastReview.body,
          ctx.replies!,
          ...(ctx.replyContext ? [ctx.replyContext] : [])
        )
      } catch (err: unknown) {
        ctx.failedModel = replyModel
        recordTokenCall(ctx, 'reply', replyModel, (err as { usage?: LLMUsage } | null | undefined)?.usage, err)
        if (err instanceof ContentFilterError) {
          refuseCall(ctx, 'reply', err, replyModel)
          // A posted decline counts as the answer, so the question is never sent to the model again.
          const decline = REPLY_DECLINED_TEXT + buildReplyFooter(config.agentIdentity, replyModel, getJobUrl())
          let answered = ctx.dryRun
          if (ctx.dryRun) {
            console.log('\n=== DRY RUN — Reply declined (not posted) ===\n')
            console.log(decline)
          } else {
            try {
              noteResult(ctx, 'answer', await ctx.adapter.postReply(ctx.prId, ctx.replies![ctx.replies!.length - 1].parentId, decline))
              answered = true
            } catch (postErr: unknown) {
              console.warn(`  Decline reply not posted (${errorText(postErr)})`)
            }
          }
          // The re-review that was diverted to this reply is not discarded: the decision resumes without the divert.
          if (ctx.divertedFromReview) {
            ctx.replyDeclined = true
            return State.JUDGE_REVIEW
          }
          if (answered) {
            ctx.action = 'REPLY'
            ctx.skipReason = undefined
            return State.DONE
          }
          // A review that ran upstream keeps its NO_CHANGE label, as at the reply-limit skip.
          if (ctx.action !== 'NO_CHANGE') {
            ctx.action = 'SKIP'
            ctx.skipReason = 'Reply declined by the content filter; nothing was posted'
          }
          return State.SKIP
        }
        throw err
      }
      recordTokenCall(ctx, 'reply', replyModel, result.usage)
      addUsage(ctx, result.usage)
      ;(ctx.remainderRequests ??= []).push({ usage: result.usage, model: replyModel })

      const replyBody = spaceLists(result.text.trimEnd()) + buildReplyFooter(config.agentIdentity, replyModel, getJobUrl())

      if (ctx.dryRun) {
        console.log('\n=== DRY RUN — Reply output (not posted) ===\n')
        console.log(replyBody)
        console.log('\n=== End of reply ===\n')
      } else {
        const targetParentId = ctx.replies![ctx.replies!.length - 1].parentId
        noteResult(ctx, 'answer', await ctx.adapter.postReply(ctx.prId, targetParentId, replyBody))
        console.log('Done. Reply posted to PR.\n')
      }
      ctx.action = 'REPLY'
      ctx.skipReason = undefined   // a reply isn't a skip; drop any NO_CHANGE reason set upstream
      return State.DONE
    }

    case State.LOAD_PROMPT: {
      console.log('Loading prompt...')
      ctx.prompt = await loadPrompt(ctx.adapter, ctx.prInfo!, ctx.promptPath, ctx.changedFiles, ctx.diff)
      console.log(`  Prompt source: ${promptLabel(ctx.prompt)}`)
      return State.FETCH_CONTEXT
    }

    case State.FETCH_CONTEXT: {
      console.log('Fetching file context...')
      ctx.fileContexts = await fetchContext(
        ctx.adapter,
        ctx.changedFiles!,
        ctx.prInfo!.sourceCommit,
        ctx.diff!,
        config.context.maxFiles,
        config.context.maxFileLines
      )
      console.log(`  Fetched full content for ${ctx.fileContexts.length} file(s)`)
      return State.ESTIMATE_TOKENS
    }

    case State.ESTIMATE_TOKENS: {
      const tok = (chars: number) => defaultTokenEstimator.estimate(chars)
      // Per-section sizes (~chars/4) so an over-budget run shows WHERE the tokens went —
      // a huge diff vs many file contexts vs a long review/reply history — not just a total.
      const shown = (s: string) => shownLength(s, config.review.lineNumbers)
      const sizes = () => {
        const files = ctx.fileContexts!.reduce((sum, f) => sum + shown(f.content), 0)
        const reviews = (ctx.previousReviews ?? []).reduce((sum, r) => sum + r.body.length, 0) + (ctx.inline?.prior?.block.length ?? 0)
        const replies = (ctx.replies ?? []).reduce((sum, r) => sum + r.body.length, 0)
        const prompt = ctx.prompt!.content.length
        const diff = shown(ctx.filteredDiff!)
        const delta = shown(ctx.deltaDiff ?? '')
        return {
          total: tok(prompt + diff + delta + files + reviews + replies),
          prompt: tok(prompt), diff: tok(diff), delta: tok(delta),
          files: tok(files), filesN: ctx.fileContexts!.length,
          reviews: tok(reviews), reviewsN: (ctx.previousReviews ?? []).length,
          replies: tok(replies), repliesN: (ctx.replies ?? []).length,
        }
      }
      const fmt = (s: ReturnType<typeof sizes>) =>
        `prompt ${s.prompt.toLocaleString()} | diff ${s.diff.toLocaleString()} | delta ${s.delta.toLocaleString()} | files ${s.files.toLocaleString()} (${s.filesN}) | prev_reviews ${s.reviews.toLocaleString()} (${s.reviewsN}) | replies ${s.replies.toLocaleString()} (${s.repliesN})`

      let s = sizes()
      const firstSizes = s
      // Input budget: MAX_INPUT_TOKENS and the context window (minus output reserve), whichever is smaller, so a big diff degrades/skips instead of hitting a 400.
      // The diff goes to both reviewer and judge, so cap by the smaller window.
      const reviewerWindow = contextWindowFor(config.anthropic.model, true)
      const ctxWindow = config.judge.model ? Math.min(reviewerWindow, contextWindowFor(config.judge.model)) : reviewerWindow
      const ctxCap = ctxWindow > 0 ? ctxWindow - config.anthropic.maxTokens : 0
      const limits = [config.anthropic.maxInputTokens, ctxCap].filter(n => n > 0)
      const max = limits.length ? Math.min(...limits) : 0
      console.log(`  Estimated input: ~${s.total.toLocaleString()} tokens  [${fmt(s)}]`)

      // A delta larger than the full PR diff means the branch merged its target in (commit-to-commit delta captured the merge) — drop it and review the bounded full diff.
      if (ctx.deltaDiff && s.delta > s.diff) {
        console.warn(`  Delta (${s.delta.toLocaleString()} tok) exceeds full PR diff (${s.diff.toLocaleString()} tok) — likely a merged target branch; dropping delta, reviewing full diff`)
        ctx.deltaDiff = ''
        // A full-diff review saw more than the narrowed files, so it must never be silenced as a quiet merge.
        ctx.mergeNarrowed = undefined
        ctx.deltaBase = undefined
        s = sizes()
        console.log(`  Re-estimated input: ~${s.total.toLocaleString()} tokens (full diff, no delta)  [${fmt(s)}]`)
      }

      // Degrade before skipping: file contexts are the largest optional payload —
      // drop them and review diff-only rather than skip a large PR entirely.
      if (max > 0 && s.total > max && ctx.fileContexts!.length > 0) {
        console.warn(`  Over input budget (${max.toLocaleString()}) — file contexts are ${s.files.toLocaleString()} tokens across ${s.filesN} file(s); dropping them, reviewing diff-only`)
        ctx.fileContexts = []
        ctx.degraded = true
        s = sizes()
        console.log(`  Re-estimated input: ~${s.total.toLocaleString()} tokens (diff-only)  [${fmt(s)}]`)
      }

      ctx.estimatedInputTokens = s.total
      const breakdown = (z: typeof s): EstimateBreakdown => ({ total: z.total, prompt: z.prompt, diff: z.diff, delta: z.delta, files: z.files, file_count: z.filesN, prev_reviews: z.reviews, prev_review_count: z.reviewsN, replies: z.replies, reply_count: z.repliesN })
      ctx.estimateBreakdown = breakdown(s)
      ctx.estimateBreakdownInitial = s !== firstSizes ? breakdown(firstSizes) : undefined
      ctx.stageEstimates = { ...ctx.stageEstimates, review: { tokens: s.total, ...(ctx.degraded ? { contexts_dropped: true as const } : {}) } }

      if (max > 0 && s.total > max && config.review.bundledReview) {
        console.log('  Still over budget — switching to bundled review')
        ctx.inputBudget = max
        return State.BUNDLED_REVIEW
      }

      if (max > 0 && s.total > max) {
        ctx.action = 'SKIP'
        ctx.skipReason = `Estimated input ~${s.total.toLocaleString()} tokens exceeds the input budget (${max.toLocaleString()}; min of MAX_INPUT_TOKENS and model context) even without file context — ${fmt(s)}`
        return State.SKIP
      }
      return State.CALL_MODEL
    }

    case State.CALL_MODEL: {
      // Runtime prompt add-ons (opt-in) — appended without touching the base template
      let content = ctx.prompt!.content
      if (config.review.maxFindings > 0) {
        content += `\n\n## FINDINGS LIMIT\nReport at most ${config.review.maxFindings} findings, prioritized by severity and impact. If more exist, include only the most important and omit the rest.`
      }
      if (config.review.splitCheck) {
        content += `\n\n## SPLIT CHECK\nIf this PR spans multiple independent themes that could each be a separate, independently-reviewable PR, populate the \`can_be_split\` array — one entry per theme. If the PR is cohesive, leave it empty.`
      }
      const claimIds = ctx.inline?.claimIdsFor?.() ?? []
      const crossFile = config.review.compactCrossFileFixes
      if (claimIds.length > 0) content += priorStatusAddon(crossFile)
      const reviewPrompt = { ...ctx.prompt!, content }
      const recommend = config.lenses.recommend && ctx.reviewNumber === 1
      const recommendTail: [boolean?] = recommend ? [true] : []
      if (config.review.promptCache) ctx.promptCache = planPromptCache(ctx)
      if (ctx.promptCache && config.review.cachedPassEffort) ctx.promptCache.pass_effort = planPassEffort(ctx.promptCache)
      const cache = ctx.promptCache?.reviewer_marked
        ? { schema: sharedOutputSchema({ lensRecommendation: recommend, alsoAffects: hiBench(ctx), scenario: !!config.review.highImpact, firstPassSites: fpSites(ctx) }), ...(ctx.promptCache.session_id ? { sessionId: ctx.promptCache.session_id } : {}) }
        : undefined
      const reviewTail: [boolean?, { schema: Record<string, unknown>; sessionId?: string }?, { block: string }?, (readonly string[])?, boolean?] =
        ctx.inline?.prior ? (claimIds.length > 0 ? (crossFile ? [recommend, cache, ctx.inline.prior, claimIds, true] : [recommend, cache, ctx.inline.prior, claimIds]) : [recommend, cache, ctx.inline.prior]) : cache ? [recommend, cache] : recommendTail

      const call = () => runReview(
        config.llmApiKey,
        config.anthropic.model,
        config.anthropic.maxRetries,
        config.anthropic.maxTokens,
        config.review.effort,
        ctx.prInfo!,
        ctx.filteredDiff!,
        ctx.fileContexts!,
        reviewPrompt,
        ctx.previousReviews ?? [],
        ctx.replies ?? [],
        ctx.deltaDiff ?? '',
        config.review.lineNumbers,
        ...reviewTail,
      )
      // Backstop for an under-counted estimate: on a context-length rejection, drop file contexts
      // and retry diff-only; if the diff alone won't fit, skip rather than let the API error.
      const refused: { err?: ContentFilterError } = {}
      const result = await (async () => {
        for (;;) {
          try {
            const answer = await call()
            recordPassCall(ctx, 'review', config.anthropic.maxTokens, undefined, answer.usage)
            return answer
          } catch (err: unknown) {
            // Every attempt is logged, so a truncated or context-rejected first try still shows in pass_calls.
            recordPassCall(ctx, 'review', config.anthropic.maxTokens, undefined, (err as { usage?: LLMUsage }).usage, err)
            if (err instanceof ContentFilterError && !ctx.outcomeSink) {
              refused.err = err
              return null
            }
            if (!isContextLengthError(err)) throw err
            if (ctx.fileContexts!.length === 0) return null
            console.warn('  Prompt exceeded the model context — dropping file contexts, retrying diff-only')
            ctx.fileContexts = []
            ctx.degraded = true
            ctx.stageEstimates = { ...ctx.stageEstimates, review: { tokens: null, contexts_dropped: true } }
          }
        }
      })()
      if (refused.err) {
        refuseCall(ctx, 'review', refused.err, config.anthropic.model)
        return State.POST_FILTER_NOTICE
      }
      if (!result) {
        ctx.action = 'SKIP'
        ctx.skipReason = 'Diff exceeds the model context window'
        return State.SKIP
      }
      ctx.reviewText = result.text
      ctx.reviewObject = result.review
      if (result.priorStatus) ctx.priorStatus = result.priorStatus
      // The successful attempt's user message, so a diff-only retry carries through to the passes.
      if (cache && result.cacheBlock !== undefined) ctx.cachePrefix = { system: content, schema: cache.schema, block: result.cacheBlock, ...(cache.sessionId ? { sessionId: cache.sessionId } : {}) }
      if (config.review.promptCache) ctx.reviewUsage = stageUsage(result.usage)
      if (recommend) {
        const recs = result.lensRecommendations ?? null
        ctx.lensRecommendations = recs
        console.log(`  Lens recommendations: ${recs ? recs.map(r => `${r.lens} (${r.reason})`).join(', ') || 'none' : 'unavailable'}`)
      }
      addUsage(ctx, result.usage)
      ;(ctx.remainderRequests ??= []).push({ usage: result.usage, model: config.anthropic.model })
      return State.CHECK_NO_CHANGE
    }

    case State.CHECK_NO_CHANGE: {
      if (isNoChange(ctx.reviewText!)) {
        // NO_CHANGE is a re-review signal; on a first review it's a reviewer malfunction — error
        // (CI retries) rather than silently skip a never-reviewed PR as "no changes since last".
        if ((ctx.previousReviews?.length ?? 0) === 0) {
          throw new Error('Reviewer returned NO_CHANGE on a first review — refusing to silently skip')
        }
        console.log('  Reviewer: NO_CHANGE')
        ctx.action = 'NO_CHANGE'
        ctx.skipReason = 'No changes since last review'
        // renderReview yields NO_CHANGE for any truthy no_change and drops findings, so only a coherent structured verdict counts.
        if (ctx.reviewObject ? ctx.reviewObject.no_change === true && ctx.reviewObject.findings?.length === 0 : ctx.reviewText === 'NO_CHANGE') markHeadChecked(ctx)
        // No code change, but a developer may have replied since the last review — answer them
        // rather than skip, so a reply on a PR with only trivial new commits isn't dropped.
        return State.CHECK_REPLIES
      }
      return State.BREADTH_REVIEW
    }

    case State.BREADTH_REVIEW: {
      // Breadth findings are only ever posted after judging, so without a judge the call would be paid for and lost.
      if (!config.breadth.enabled) { ctx.breadthStatus = 'disabled'; return State.SECOND_LOOK }
      if (!config.judge.model) { ctx.breadthStatus = 'skipped_no_judge'; return State.SECOND_LOOK }
      if (ctx.reviewNumber > 1) { ctx.breadthStatus = 'skipped_rereview'; return State.SECOND_LOOK }

      const firstPass = ctx.reviewObject?.findings ?? []
      const coverage = fileCoverage(ctx.filteredDiff!, firstPass)
      ctx.untouchedFiles = coverage.untouched
      if (coverage.reviewable.length < config.breadth.minFiles) { ctx.breadthStatus = 'skipped_small'; return State.SECOND_LOOK }
      if (coverage.untouched.length < config.breadth.minUntouched) { ctx.breadthStatus = 'skipped_few_untouched'; return State.SECOND_LOOK }
      const remaining = config.review.maxFindings > 0 ? config.review.maxFindings - firstPass.length : 0
      if (config.review.maxFindings > 0 && remaining <= 0) { ctx.breadthStatus = 'skipped_limit'; return State.SECOND_LOOK }

      const { model, effort } = breadthPass()
      const fp = fpSites(ctx)
      const ids = fp ? firstPassIds(firstPass, firstPass) : undefined
      const system = breadthSystemPrompt(ctx.prompt!.content, remaining, config.judge.shownAnchors, fp)
      ctx.breadthPlan = config.breadth.priorityTargets ? prioritizeUntouched(coverage.untouched, ctx.filteredDiff!, firstPass) : undefined
      const briefing = ids ? breadthBriefing(firstPass, coverage.untouched, ctx.breadthPlan, ids.tags) : breadthBriefing(firstPass, coverage.untouched, ctx.breadthPlan)
      const prefix = sharedPrefix(ctx, 'breadth')
      const overlay = prefix ? breadthOverlay(remaining, config.judge.shownAnchors, fp) : ''
      const estimate = prefix ? cachedEstimate(prefix, overlay, briefing) : ctx.estimatedInputTokens + defaultTokenEstimator.estimate(system.length - ctx.prompt!.content.length + briefing.length)
      ctx.stageEstimates = { ...ctx.stageEstimates, breadth: { tokens: estimate } }
      // A 0 limit means "disabled", as in ESTIMATE_TOKENS; without this filter MAX_INPUT_TOKENS=0 would skip every breadth pass.
      const limits = [config.anthropic.maxInputTokens, contextWindowFor(model) - extraPassMaxTokens(ctx)].filter(n => n > 0)
      const budget = limits.length ? Math.min(...limits) : Infinity
      if (estimate > budget) {
        ctx.breadthStatus = 'skipped_budget'
        console.log(`  Breadth review skipped: ~${estimate.toLocaleString()} tokens exceeds the ${model} budget (${budget.toLocaleString()})`)
        return State.SECOND_LOOK
      }
      // The benchmark entrypoint kills the agent at the deadline and a killed run scores nothing, so breadth must leave the judge the second half.
      const elapsedSeconds = (Date.now() - ctx.startTime) / 1000
      if (ctx.outcomeSink && elapsedSeconds > config.breadth.benchmarkDeadlineSeconds / 2) {
        ctx.breadthStatus = 'skipped_time'
        console.log(`  Breadth review skipped: ${Math.round(elapsedSeconds)}s elapsed, over half the ${config.breadth.benchmarkDeadlineSeconds}s benchmark deadline`)
        return State.SECOND_LOOK
      }
      const limitMs = passTimeLeftMs(ctx)
      if (limitMs !== undefined && limitMs <= 0) {
        ctx.breadthStatus = 'skipped_time'
        console.log(`  Breadth review skipped: no time left before the ${passStopAtSeconds()}s pass deadline`)
        return State.SECOND_LOOK
      }

      ctx.breadthModel = model
      if (config.judge.shownAnchors) ctx.shownBreadth = buildShownSource(ctx.filteredDiff!, ctx.fileContexts ?? [])
      console.log(`  Breadth review: ${coverage.untouched.length} untouched of ${coverage.reviewable.length} reviewable file(s)`)
      const breadthSchema: [string?, Record<string, unknown>?] = hiBench(ctx) || fp ? ['breadth', findingsOutputSchema({ alsoAffects: hiBench(ctx), firstPassSites: fp })] : []
      try {
        const result = await withPassDeadline(limitMs, signal => {
          const tail: [string?, Record<string, unknown>?, AbortSignal?] = signal ? ['breadth', breadthSchema[1], signal] : breadthSchema
          const uncached = () => runBreadth(
            config.llmApiKey, model, config.judge.maxRetries, extraPassMaxTokens(ctx), effort,
            ctx.prInfo!, ctx.filteredDiff!, ctx.fileContexts ?? [], system, briefing, config.review.lineNumbers, ...tail,
          )
          return prefix
            ? cachedOrUncached(ctx, 'breadth', limitMs, () => effortPass(ctx, 'breadth', limitMs, extra => runSharedPass(config.llmApiKey, model, config.judge.maxRetries, extraPassMaxTokens(ctx), effort, prefix, briefing, overlay, 'breadth', signal, extra)), uncached)
            : uncached()
        })
        ctx.breadthFindings = result.findings
        ctx.breadthPromptHash = result.promptHash
        ctx.breadthUsage = stageUsage(result.usage)
        addUsage(ctx, result.usage)
        if (ids) addFirstPassSites(ctx, sanitizeFirstPassSites(result.firstPassSites, ids.index, 'breadth'), 'breadth', 'Breadth')
        ctx.breadthStatus = 'succeeded'
        console.log(`  Breadth review: ${coverage.untouched.length} untouched file(s) → ${result.findings.length} finding(s)`)
        // Last in the try, so a throw above is recorded once by the catch, never twice.
        recordPassCall(ctx, 'breadth', extraPassMaxTokens(ctx), limitMs, callUsageOf(result), undefined, passEffortSent(ctx, sharedPrefix(ctx, 'breadth')))
      } catch (err: unknown) {
        // A truncated response carries its usage; count it so the record shows what the failed call cost.
        const e = err as Error & { usage?: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number; cost_usd?: number; reasoning_tokens?: number } }
        const used = hasCallUsage(e) ? e.usage : spentUsage(err, e.usage)
        if (used) {
          ctx.breadthUsage = stageUsage(used)
          addUsage(ctx, used)
        }
        recordPassCall(ctx, 'breadth', extraPassMaxTokens(ctx), limitMs, callUsageOf(e), err, passEffortSent(ctx, sharedPrefix(ctx, 'breadth')))
        if (err instanceof DeadlineAbortError) {
          ctx.breadthStatus = 'aborted_time'
          console.warn(`  Breadth review stopped at the ${passStopAtSeconds()}s pass deadline (${Math.round((Date.now() - ctx.startTime) / 1000)}s elapsed) — continuing with first-pass findings only`)
        } else {
          if (err instanceof ContentFilterError) noteContentFilter(ctx, 'breadth', err)
          ctx.breadthStatus = 'failed'
          console.warn(`  Breadth review FAILED (${isContextLengthError(err) ? 'context length' : e.message}) — continuing with first-pass findings only`)
        }
      }
      return State.SECOND_LOOK
    }

    case State.SECOND_LOOK: {
      const next = stageAfterSecondLook()
      // Second-look candidates are only ever posted after judging (same as breadth); a re-review targets the delta, not a full re-read.
      if (!config.review.secondLook) { ctx.secondLookStatus = 'disabled'; return next }
      if (!config.judge.model) { ctx.secondLookStatus = 'skipped_no_judge'; return next }
      if (ctx.reviewNumber > 1) { ctx.secondLookStatus = 'skipped_rereview'; return next }

      const firstPass = ctx.reviewObject?.findings ?? []
      const breadth = ctx.breadthFindings ?? []
      const flagged = flaggedFiles(ctx.filteredDiff!, config.review.secondLookBreadthTargets ? [...firstPass, ...breadth] : firstPass)
      if (flagged.length === 0) { ctx.secondLookStatus = 'skipped_no_findings'; return next }

      const remaining = config.review.maxFindings > 0 ? config.review.maxFindings - firstPass.length - breadth.length : 0
      if (config.review.maxFindings > 0 && remaining <= 0) { ctx.secondLookStatus = 'skipped_limit'; return next }

      const sections = splitDiffByFile(ctx.filteredDiff!)
      const restrictedDiff = flagged.map(p => sections.get(p) ?? '').join('')
      const flaggedSet = new Set(flagged)
      const contexts = (ctx.fileContexts ?? []).filter(c => flaggedSet.has(normalizeFindingPath(c.path, flagged)))
      const known = findingsInFiles([...firstPass, ...breadth], flagged)

      const model = config.anthropic.model
      const hi = !!config.review.highImpact
      const fp = fpSites(ctx)
      const ids = fp ? firstPassIds(firstPass, known) : undefined
      const system = secondLookSystemPrompt(ctx.prompt!.content, remaining, config.judge.shownAnchors, hi, fp)
      const briefing = ids ? secondLookBriefing(known, ids.tags) : secondLookBriefing(known)
      const prefix = sharedPrefix(ctx, 'second_look')
      const overlay = prefix ? secondLookOverlay(remaining, config.judge.shownAnchors, hi, fp) : ''
      const sharedBriefing = prefix ? secondLookFilesBriefing(flagged, briefing) : ''
      // Estimate on the restricted inputs, not the full diff, so a large PR with few flagged files isn't needlessly skipped.
      // shownLength on the numbered payloads (diff + file contexts) so the guard counts the line-number gutter, as ESTIMATE_TOKENS does.
      const shownSL = (s: string) => shownLength(s, config.review.lineNumbers)
      const estimate = prefix ? cachedEstimate(prefix, overlay, sharedBriefing) : defaultTokenEstimator.estimate(system.length + shownSL(restrictedDiff) + briefing.length + contexts.reduce((n, c) => n + shownSL(c.content), 0))
      ctx.stageEstimates = { ...ctx.stageEstimates, second_look: { tokens: estimate } }
      const limits = [config.anthropic.maxInputTokens, contextWindowFor(model) - extraPassMaxTokens(ctx)].filter(n => n > 0)
      const budget = limits.length ? Math.min(...limits) : Infinity
      if (estimate > budget) {
        ctx.secondLookStatus = 'skipped_budget'
        console.log(`  Second-look skipped: ~${estimate.toLocaleString()} tokens exceeds the ${model} budget (${budget.toLocaleString()})`)
        return next
      }
      // Same deadline guard as breadth: a killed benchmark run scores nothing, so leave the judge the second half.
      const elapsedSeconds = (Date.now() - ctx.startTime) / 1000
      if (ctx.outcomeSink && elapsedSeconds > config.breadth.benchmarkDeadlineSeconds / 2) {
        ctx.secondLookStatus = 'skipped_time'
        console.log(`  Second-look skipped: ${Math.round(elapsedSeconds)}s elapsed, over half the ${config.breadth.benchmarkDeadlineSeconds}s benchmark deadline`)
        return next
      }
      const limitMs = passTimeLeftMs(ctx)
      if (limitMs !== undefined && limitMs <= 0) {
        ctx.secondLookStatus = 'skipped_time'
        console.log(`  Second-look skipped: no time left before the ${passStopAtSeconds()}s pass deadline`)
        return next
      }

      if (config.judge.shownAnchors) ctx.shownSecondLook = prefix ? buildShownSource(ctx.filteredDiff!, ctx.fileContexts ?? []) : buildShownSource(restrictedDiff, contexts)
      console.log(`  Second-look: re-reading ${flagged.length} flagged file(s), excluding ${known.length} known finding(s)`)
      const secondLookSchema: [Record<string, unknown>?] = hi || fp ? [findingsOutputSchema({ alsoAffects: hiBench(ctx), scenario: hi, firstPassSites: fp })] : []
      try {
        const result = await withPassDeadline(limitMs, signal => {
          const tail: [Record<string, unknown>?, AbortSignal?] = signal ? [secondLookSchema[0], signal] : secondLookSchema
          const uncached = () => runBreadth(
            config.llmApiKey, model, config.anthropic.maxRetries, extraPassMaxTokens(ctx), config.review.effort,
            ctx.prInfo!, restrictedDiff, contexts, system, briefing, config.review.lineNumbers, 'second-look', ...tail,
          )
          return prefix
            ? cachedOrUncached(ctx, 'second_look', limitMs, () => effortPass(ctx, 'second_look', limitMs, extra => runSharedPass(config.llmApiKey, model, config.anthropic.maxRetries, extraPassMaxTokens(ctx), config.review.effort, prefix, sharedBriefing, overlay, 'second-look', signal, extra)), () => {
                if (config.judge.shownAnchors) ctx.shownSecondLook = buildShownSource(restrictedDiff, contexts)
                return uncached()
              })
            : uncached()
        })
        ctx.secondLookFindings = result.findings
        ctx.secondLookPromptHash = result.promptHash
        ctx.secondLookUsage = stageUsage(result.usage)
        addUsage(ctx, result.usage)
        if (ids) addFirstPassSites(ctx, sanitizeFirstPassSites(result.firstPassSites, ids.index, 'second_look'), 'second_look', 'Second-look')
        ctx.secondLookStatus = 'succeeded'
        console.log(`  Second-look: ${flagged.length} flagged file(s) → ${result.findings.length} additional finding(s)`)
        recordPassCall(ctx, 'second_look', extraPassMaxTokens(ctx), limitMs, callUsageOf(result), undefined, passEffortSent(ctx, sharedPrefix(ctx, 'second_look')))
      } catch (err: unknown) {
        const e = err as Error & { usage?: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number; cost_usd?: number; reasoning_tokens?: number } }
        const used = hasCallUsage(e) ? e.usage : spentUsage(err, e.usage)
        if (used) {
          ctx.secondLookUsage = stageUsage(used)
          addUsage(ctx, used)
        }
        recordPassCall(ctx, 'second_look', extraPassMaxTokens(ctx), limitMs, callUsageOf(e), err, passEffortSent(ctx, sharedPrefix(ctx, 'second_look')))
        if (err instanceof DeadlineAbortError) {
          ctx.secondLookStatus = 'aborted_time'
          console.warn(`  Second-look stopped at the ${passStopAtSeconds()}s pass deadline (${Math.round((Date.now() - ctx.startTime) / 1000)}s elapsed) — continuing with first-pass and breadth findings only`)
        } else {
          if (err instanceof ContentFilterError) noteContentFilter(ctx, 'second_look', err)
          ctx.secondLookStatus = 'failed'
          console.warn(`  Second-look FAILED (${isContextLengthError(err) ? 'context length' : e.message}) — continuing with first-pass and breadth findings only`)
        }
      }
      return next
    }

    case State.LENS_REVIEW: {
      // Same stage skips as second-look: lens candidates only post after judging; a re-review runs them only with ENABLE_LENS_REREVIEW.
      const lenses = activeLenses(config.lenses)
      const placements = resolvePlacements(config.lenses).placements
      const model = config.lenses.model || config.anthropic.model
      const runs: LensRun[] = []
      ctx.lensRuns = runs
      const sectionOf = (lens: Lens): boolean => placements.get(lens.name) === 'section'
      const stageSkip: LensStatus | undefined = !config.judge.model ? 'skipped_no_judge' : ctx.reviewNumber > 1 && config.lenses.everyReview !== true ? 'skipped_rereview' : undefined
      if (stageSkip) {
        for (const lens of lenses) runs.push({ name: lens.name, status: stageSkip, model, findings: [], ...(sectionOf(lens) ? { placement: 'section' as const } : {}) })
        return State.JUDGE_REVIEW
      }

      const effort = config.lenses.model ? '' : config.review.effort
      const earlier = [...(ctx.reviewObject?.findings ?? []), ...(ctx.breadthFindings ?? []), ...(ctx.secondLookFindings ?? [])]
      const limits = [config.anthropic.maxInputTokens, contextWindowFor(model) - extraPassMaxTokens(ctx)].filter(n => n > 0)
      const budget = limits.length ? Math.min(...limits) : Infinity
      const rereview = ctx.reviewNumber > 1
      const history = lensHistory(ctx)
      const paths = (ctx.changedFiles ?? []).map(f => f.path)
      let halt: LensStatus | undefined
      for (const lens of lenses) {
        const section = sectionOf(lens)
        const run: LensRun = { name: lens.name, status: 'failed', model, findings: [], ...(section ? { placement: 'section' as const } : {}) }
        runs.push(run)
        // A section lens has its own cap, so a MAX_FINDINGS halt from the findings lenses does not reach it.
        if (halt && !(section && halt === 'skipped_limit')) { run.status = halt; continue }

        const known = [...earlier, ...runs.flatMap(r => r.findings)]
        const remaining = section ? lens.cap ?? 25 : config.review.maxFindings > 0 ? config.review.maxFindings - known.length : lens.cap ?? 0
        if (!section && config.review.maxFindings > 0 && remaining <= 0) { run.status = halt = 'skipped_limit'; continue }

        // The shown-line allowance rewrites a clause only some overlays contain, and a section lens never takes unchanged lines.
        const shownOk = !!config.judge.shownAnchors && !section && lens.overlay.includes(SHOWN_LINE_CLAUSE)
        const system = lensSystemPrompt(ctx.prompt!.content, lens, remaining, shownOk)
        const briefing = lensBriefing(section ? [] : known)
        const prefix = sharedPrefix(ctx, `lens:${lens.name}`)
        const overlay = prefix ? lensOverlay(lens, remaining, shownOk) : ''
        const estimate = prefix ? cachedEstimate(prefix, overlay, briefing) : ctx.estimatedInputTokens + defaultTokenEstimator.estimate(system.length - ctx.prompt!.content.length + briefing.length)
        ctx.stageEstimates = { ...ctx.stageEstimates, [`lens:${lens.name}`]: { tokens: estimate } }
        if (estimate > budget) {
          run.status = 'skipped_budget'
          console.log(`  Lens ${lens.name} skipped: ~${estimate.toLocaleString()} tokens exceeds the ${model} budget (${budget.toLocaleString()})`)
          continue
        }
        // Re-checked per lens: each is a reviewer-sized call, and a killed benchmark run scores nothing.
        const elapsedSeconds = (Date.now() - ctx.startTime) / 1000
        if (ctx.outcomeSink && elapsedSeconds > config.breadth.benchmarkDeadlineSeconds / 2) {
          run.status = halt = 'skipped_time'
          console.log(`  Lens review stopped at ${lens.name}: ${Math.round(elapsedSeconds)}s elapsed, over half the ${config.breadth.benchmarkDeadlineSeconds}s benchmark deadline`)
          continue
        }
        const limitMs = passTimeLeftMs(ctx)
        if (limitMs !== undefined && limitMs <= 0) {
          run.status = halt = 'skipped_time'
          console.log(`  Lens review stopped at ${lens.name}: no time left before the ${passStopAtSeconds()}s pass deadline`)
          continue
        }

        if (shownOk && !ctx.shownLens) ctx.shownLens = buildShownSource(ctx.filteredDiff!, ctx.fileContexts ?? [])
        console.log(`  Lens ${lens.name}: full-PR pass, excluding ${known.length} known finding(s)${section ? ' (own section)' : ''}`)
        const extras = { alsoAffects: hiBench(ctx), scenario: !!config.review.highImpact && !!lens.scenarioTag }
        const lensSchema: [Record<string, unknown>?] = extras.alsoAffects || extras.scenario ? [findingsOutputSchema(extras)] : []
        // A section lens only sees the re-review message when the delta scopes its places, so a whole-PR pass reads the first-review payload.
        const passHistory = !history || (section && (inlineActive(ctx) || !ctx.deltaDiff)) ? undefined : history
        let sectionFound: readonly ReviewFinding[] | undefined
        try {
          const result = await withPassDeadline(limitMs, signal => {
            const tail: [Record<string, unknown>?, AbortSignal?, LensHistory?] = passHistory ? [lensSchema[0], signal, passHistory] : signal ? [lensSchema[0], signal] : lensSchema
            const uncached = () => runLens(
              config.llmApiKey, model, config.anthropic.maxRetries, extraPassMaxTokens(ctx), effort,
              ctx.prInfo!, ctx.filteredDiff!, ctx.fileContexts ?? [], system, briefing, config.review.lineNumbers, `lens:${lens.name}`, ...tail,
            )
            return prefix
              ? cachedOrUncached(ctx, `lens:${lens.name}`, limitMs, () => effortPass(ctx, `lens:${lens.name}`, limitMs, extra => runSharedPass(config.llmApiKey, model, config.anthropic.maxRetries, extraPassMaxTokens(ctx), effort, prefix, briefing, overlay, `lens:${lens.name}`, signal, extra)), uncached)
              : uncached()
          })
          run.promptHash = result.promptHash
          run.usage = stageUsage(result.usage)
          addUsage(ctx, result.usage)
          run.status = 'succeeded'
          recordPassCall(ctx, `lens:${lens.name}`, extraPassMaxTokens(ctx), limitMs, callUsageOf(result), undefined, passEffortSent(ctx, sharedPrefix(ctx, `lens:${lens.name}`)))
          if (section) {
            sectionFound = result.findings
          } else {
            let found = result.findings
            // A section lens placed in Findings still has its kind, path and added-line rules enforced before the main judge sees it.
            if (lens.section.kinds) found = intakeSection(lens, found, { filteredDiff: ctx.filteredDiff!, fileContexts: ctx.fileContexts ?? [] }).places.map(placeAsFinding)
            if (rereview) {
              const gated = ctx.deltaDiff ? gateToDelta(found, ctx.deltaDiff, paths) : { kept: found, outside: 0 }
              found = gated.kept
              run.rereview = { outside_delta: gated.outside }
            }
            run.findings = found
            console.log(`  Lens ${lens.name}: ${found.length} finding(s)`)
          }
        } catch (err: unknown) {
          const e = err as Error & { usage?: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number; cost_usd?: number; reasoning_tokens?: number } }
          const used = hasCallUsage(e) ? e.usage : spentUsage(err, e.usage)
          if (used) {
            run.usage = stageUsage(used)
            addUsage(ctx, used)
          }
          recordPassCall(ctx, `lens:${lens.name}`, extraPassMaxTokens(ctx), limitMs, callUsageOf(e), err, passEffortSent(ctx, sharedPrefix(ctx, `lens:${lens.name}`)))
          if (err instanceof DeadlineAbortError) {
            run.status = 'aborted_time'
            halt = 'skipped_time'
            console.warn(`  Lens ${lens.name} stopped at the ${passStopAtSeconds()}s pass deadline (${Math.round((Date.now() - ctx.startTime) / 1000)}s elapsed) — continuing without its findings`)
          } else {
            if (err instanceof ContentFilterError) noteContentFilter(ctx, `lens:${lens.name}`, err)
            console.warn(`  Lens ${lens.name} FAILED (${isContextLengthError(err) ? 'context length' : e.message}) — continuing without its findings`)
          }
        }
        // Outside the try so a section-stage error is not logged as a failed lens call.
        if (sectionFound) await sectionStage(ctx, lens, run, sectionFound, budget)
      }
      return State.JUDGE_REVIEW
    }

    case State.JUDGE_REVIEW: {
      const reviewFindings = ctx.reviewObject ? countFindings(ctx.reviewObject) : { high: 0, medium: 0, low: 0 }
      console.log(`  Reviewer findings: ${reviewFindings.high}H / ${reviewFindings.medium}M / ${reviewFindings.low}L`)
      const noFindings = reviewFindings.high === 0 && reviewFindings.medium === 0 && reviewFindings.low === 0

      const firstPass = ctx.reviewObject?.findings ?? []
      // Everything the judge sees, built once so a re-review's lens-only judge and the normal judge send the same request.
      const makeJudge = () => {
        const breadth = ctx.breadthFindings ?? []
        const secondLook = ctx.secondLookFindings ?? []
        const lens = (ctx.lensRuns ?? []).flatMap(r => r.findings)
        // Order is load-bearing: the boundary arg (firstPass.length) keeps review as trusted-anchor, breadth+second_look+lens changed-line-only.
        const candidates = [
          ...firstPass.map(f => ({ ...f, origin: 'review' as const })),
          ...breadth.map(f => ({ ...f, origin: 'breadth' as const })),
          ...secondLook.map(f => ({ ...f, origin: 'second_look' as const })),
          ...(ctx.lensRuns ?? []).flatMap(r => r.findings.map(f => ({ ...f, origin: `lens:${r.name}` as const }))),
        ]
        const extra = breadth.length > 0 || secondLook.length > 0 || lens.length > 0
        const judgeInput = extra ? { ...ctx.reviewObject!, findings: [...firstPass, ...breadth, ...secondLook, ...lens] } : ctx.reviewObject!
        const suggestedFixes = !!config.judge.suggestedFixes
        const counterparts = !!ctx.outcomeSink && config.benchmarkCounterpartRows
        const alsoAffects = hiBench(ctx)
        const sites = ctx.firstPassSites?.size ? ctx.firstPassSites : undefined
        const routing = sectionRouting(ctx)
        const compactText = inlineCompact(ctx)
        const judgeOptions: JudgeOptions | undefined = config.judge.quality || config.judge.shownAnchors || config.judge.proposals || suggestedFixes || counterparts || alsoAffects || sites || routing || compactText
          ? {
              quality: config.judge.quality,
              proposals: config.judge.proposals,
              shownAnchors: config.judge.shownAnchors
                ? {
                    judge: buildShownSource(ctx.filteredDiff!, config.judge.fileContext ? ctx.fileContexts ?? [] : []), breadth: ctx.shownBreadth, secondLook: ctx.shownSecondLook, secondLookFrom: firstPass.length + breadth.length,
                    ...(lens.length ? { lens: ctx.shownLens, lensFrom: firstPass.length + breadth.length + secondLook.length } : {}),
                  }
                : undefined,
              ...(suggestedFixes ? { proposals: true, codeProposals: true } : {}),
              ...(counterparts ? { counterparts: true } : {}),
              ...(alsoAffects ? { alsoAffects: true } : {}),
              ...(sites ? { firstPassSites: sites } : {}),
              ...(routing ? { route: routing.route } : {}),
              ...(compactText ? { compactText: true } : {}),
            }
          : undefined
        const judgeOpen = ctx.inline?.judgeOpen
        const confirm = ctx.inline?.confirmFor?.({ priorStatus: ctx.priorStatus, candidates, noChange: ctx.reviewObject?.no_change === true })
        const judgeTail: [JudgeOptions?, { block: string }?, (boolean | 'undecided')?, ConfirmInput?] = inlineActive(ctx) ? (inlineCompact(ctx) ? [judgeOptions, judgeOpen, 'undecided', confirm] : [judgeOptions, judgeOpen, true]) : judgeOpen ? [judgeOptions, judgeOpen] : judgeOptions ? [judgeOptions] : []
        const call = async () => {
          const result = await runJudge(
            config.llmApiKey,
            config.judge.model,
            config.judge.maxRetries,
            config.anthropic.maxTokens,
            config.judge.effort,
            ctx.filteredDiff!,
            judgeInput,
            config.judge.fileContext ? ctx.fileContexts ?? [] : [],
            config.judge.policy,
            config.review.lineNumbers,
            extra ? firstPass.length : undefined,
            ...judgeTail,
          )
          if (confirm) ctx.inline?.noteConfirmations?.(confirm.ids, result.confirmations ?? [])
          return result
        }
        return { candidates, call, commit: () => routing?.commit() }
      }

      // A re-review where only findings lenses found something: judge those candidates alone first, so a dry reviewer does not hide them behind the 0-finding gate below.
      const lensOnly = noFindings && ctx.reviewNumber > 1 && ctx.force !== 're-review' && !!config.judge.model && !ctx.lensCandidatesCleared && (ctx.lensRuns ?? []).some(r => r.findings.length > 0)
      if (lensOnly) {
        const judge = makeJudge()
        try {
          const result = await judge.call()
          if ((result.kept ?? []).length > 0) {
            ctx.judgeCandidates = judge.candidates
            ctx.reviewTextBeforeJudge = ctx.reviewText
            applyJudgeResult(ctx, result)
            judge.commit()
            return State.POST_REVIEW
          }
          const model = config.judge.model
          // Routing runs before the kept count, so a judge whose kept findings all moved to a section still has to flag those places absorbed.
          judge.commit()
          addUsage(ctx, result.usage)
          ;(ctx.remainderRequests ??= []).push({ usage: stageUsage(result.usage), model })
          recordPassCall(ctx, 'judge', config.anthropic.maxTokens, undefined, result.usage)
          if (result.retryRefusal) noteContentFilter(ctx, 'judge', result.retryRefusal)
          const cache = !!config.review.promptCache
          ctx.rereviewLensJudge = {
            status: 'succeeded', model, prompt_hash: result.promptHash ?? null,
            tokens: { input: result.usage.input_tokens, output: result.usage.output_tokens, ...(cache ? { cache_read: result.usage.cache_read_input_tokens ?? 0, cache_write: result.usage.cache_creation_input_tokens ?? 0 } : {}) },
            cost_usd: result.usage.cost_usd ?? (result.usage.attempts ? estimateAttemptsCost(result.usage.attempts, model, true) : estimateAttemptsCost([result.usage], model, true)),
            kept: 0, ...(result.sanity ? { sanity: result.sanity } : {}), decisions: result.decisions ?? [],
          }
          console.log('  Re-review: the lens candidates did not survive the judge - continuing as a re-review with nothing new')
        } catch (err: unknown) {
          recordPassCall(ctx, 'judge', config.anthropic.maxTokens, undefined, (err as { usage?: LLMUsage }).usage, err)
          const refused = err instanceof ContentFilterError && !ctx.outcomeSink
          if (refused) refuseCall(ctx, 'judge', err, config.judge.model)
          else {
            const spent = (err as { usage?: LLMUsage }).usage
            if (spent) {
              addUsage(ctx, spent)
              ;(ctx.remainderRequests ??= []).push({ usage: stageUsage(spent), model: config.judge.model })
            }
          }
          ctx.rereviewLensJudge = { status: refused ? 'refused' : 'failed', model: config.judge.model, prompt_hash: null, tokens: null, cost_usd: null, kept: 0, decisions: [] }
          console.warn(`  Re-review lens judge ${refused ? 'declined by the content filter' : `failed (${(err as Error).message})`} - continuing without those candidates`)
        }
        ctx.lensCandidatesCleared = true
      }
      const lensCandidates = ctx.lensCandidatesCleared ? [] : (ctx.lensRuns ?? []).flatMap(r => r.findings)

      // 0-finding re-review: an unanswered dev reply is answered in-thread (reply priority); else suppress noise, or post one confirmation when a finding was resolved or is still open. --force re-review bypasses this and always posts.
      if (noFindings && ctx.reviewNumber > 1 && ctx.force !== 're-review') {
        // Every exit below can skip POST_REVIEW, so the section places are summarised (unposted) before any of them.
        finalizeRunSections(ctx, false)
        const lastReview = supersedeBoundary(ctx.previousReviews ?? [])
        // Agent replies carry a footer; an unanswered dev reply is one without, newer than our last review and last agent reply.
        const replies = ctx.replies ?? []
        const lastAgentReplyAt = replies.filter(r => hasReplyFooter(r.body))
          .reduce((max, r) => (r.createdOn > max ? r.createdOn : max), '')
        const unanswered = await dropRepliesDirectedElsewhere(ctx, questionsForAgent(ctx, replies.filter(r =>
          !hasReplyFooter(r.body) && !!lastReview && r.createdOn > lastReview.createdOn && r.createdOn > lastAgentReplyAt)))

        const priorHadFindings = !!lastReview && hadFindings(lastReview.body)
        const stillOpen = (ctx.reviewObject?.delta_stats?.still_open ?? 0) > 0
        const cleanPrior = !priorHadFindings && !stillOpen
        // A fix made while resolving the conflict still owes its confirmation, so only an explicit resolved count of 0 may stay quiet.
        const mergeQuiet = async () => !cleanPrior && ctx.mergeNarrowed === true && ctx.reviewObject?.delta_stats?.resolved === 0 && await headIsMergeOnReviewed(ctx)
        const agentReplies = config.reply.limitPerReview && lastReview ? agentRepliesAfter(replies, lastReview.createdOn) : replies.filter(r => hasReplyFooter(r.body)).length
        const limitReached = config.reply.maxComments > 0 && agentReplies >= config.reply.maxComments
        if (unanswered.length > 0 && limitReached) {
          // The re-review already ran and was paid for, so it finishes below instead of being discarded.
          console.log(`  Unanswered dev reply, but reply limit reached (${agentReplies}/${config.reply.maxComments}) — finishing the re-review without answering`)
        } else if (unanswered.length > 0 && !ctx.replyDeclined) {
          ctx.replies = unanswered
          ctx.divertedFromReview = true
          console.log('  Re-review found nothing new, but a developer reply is unanswered — answering it in-thread')
          // A non-quiet re-review still owes the confirmation post on the next event, so only a quiet one counts as checked.
          if (cleanPrior || await mergeQuiet()) markHeadChecked(ctx)
          return State.RESPOND_TO_REPLIES
        }

        if (cleanPrior) {
          console.log('  Re-review: no findings, prior clean, nothing open, no discussion — nothing to post, skipping')
          ctx.action = 'NO_NEW_FINDINGS'
          ctx.skipReason = 'Re-review found no new findings (prior review already clean)'
          markHeadChecked(ctx)
          return State.SKIP
        }
        if (await mergeQuiet()) {
          console.log('  Re-review after a target merge: no new findings — not posting a confirmation')
          ctx.action = 'NO_NEW_FINDINGS'
          ctx.skipReason = 'Re-review after a target-branch merge found no new findings'
          markHeadChecked(ctx)
          return State.SKIP
        }
        console.log(`  Re-review with no new findings — posting (${stillOpen ? 'findings still open' : 'prior review had findings'})`)
      }

      if (!config.judge.model) {
        ctx.judgeStatus = 'disabled'
        return State.POST_REVIEW
      }

      // The re-review gate above stays on reviewer findings; the judge runs whenever there is anything to validate.
      const breadth = ctx.breadthFindings ?? []
      const secondLook = ctx.secondLookFindings ?? []
      if (noFindings && breadth.length === 0 && secondLook.length === 0 && lensCandidates.length === 0) {
        ctx.judgeStatus = 'skipped_no_findings'
        console.log('  Skipping judge — no findings to validate')
        return State.POST_REVIEW
      }

      const judge = makeJudge()
      ctx.judgeCandidates = judge.candidates
      ctx.reviewTextBeforeJudge = ctx.reviewText
      try {
        const result = await judge.call()
        applyJudgeResult(ctx, result)
        judge.commit()
      } catch (err: unknown) {
        ctx.judgeStatus = 'failed'
        recordPassCall(ctx, 'judge', config.anthropic.maxTokens, undefined, (err as { usage?: LLMUsage }).usage, err)
        if (err instanceof ContentFilterError && !ctx.outcomeSink) {
          refuseCall(ctx, 'judge', err, config.judge.model)
          if (!noFindings) return State.POST_FILTER_NOTICE
          console.warn('  Judge declined by the content filter — posting the clean reviewer result')
          return State.POST_REVIEW
        }
        // Benchmark keeps the unjudged reviewer findings; normal mode throws so CI retries, unless the reviewer was clean and the judge ran only for breadth — then the clean review posts as it would without breadth.
        if (!ctx.outcomeSink && !noFindings) throw err
        console.warn(`  Judge failed (${(err as Error).message}) — proceeding with unjudged reviewer findings`)
      }

      return State.POST_REVIEW
    }

    case State.BUNDLED_REVIEW: {
      if (config.review.promptCache) ctx.promptCache = { ttl: '5m', reviewer_marked: false, shared_stages: [], uncached: [{ stage: 'review', reason: 'bundled' }] }
      const outcome = await runBundledReview(ctx, ctx.inputBudget!)
      if (!outcome.ok && outcome.filtered) return State.POST_FILTER_NOTICE
      if (!outcome.ok) {
        ctx.action = 'SKIP'
        ctx.skipReason = `Bundled review not possible: ${outcome.reason}`
        return State.SKIP
      }
      if (isNoChange(ctx.reviewText!)) return State.CHECK_NO_CHANGE

      // Same quiet-re-review rule as JUDGE_REVIEW: nothing found and prior review was clean means nothing worth posting.
      const merged = ctx.reviewObject!
      // A partial review must post its note, so the quiet gate does not apply when a bundle was declined.
      if (merged.findings.length === 0 && ctx.reviewNumber > 1 && ctx.force !== 're-review' && !ctx.declinedBundles) {
        const lastReview = supersedeBoundary(ctx.previousReviews ?? [])
        const priorHadFindings = !!lastReview && hadFindings(lastReview.body)
        if (!priorHadFindings && (merged.delta_stats?.still_open ?? 0) === 0) {
          finalizeRunSections(ctx, false)
          ctx.action = 'NO_NEW_FINDINGS'
          ctx.skipReason = 'Re-review found no new findings (prior review already clean)'
          markHeadChecked(ctx)
          return State.SKIP
        }
      }
      return State.POST_REVIEW
    }

    case State.POST_REVIEW: {
      // The sink takes the structured review instead of a posted comment, so cleanup, cut guard and footer don't apply.
      if (ctx.outcomeSink) {
        // Section output only reaches the record: findings.json never depends on a section lens.
        finalizeRunSections(ctx, false)
        const sunk = await ctx.outcomeSink({
          review: ctx.reviewObject!, reviewText: ctx.reviewText!, judged: ctx.judgeUsage !== undefined, judgeScores: ctx.judgeScores, judgedFindings: ctx.judgedFindings, breadthFindings: ctx.breadthFindings, secondLookFindings: ctx.secondLookFindings,
          ...(ctx.lensRuns ? { lensFindings: ctx.lensRuns.flatMap(r => r.findings) } : {}),
        })
        if (sunk && sunk.counterpartRows !== undefined) ctx.counterpartRows = sunk.counterpartRows
        if (sunk && sunk.alsoAffectsRows !== undefined) ctx.alsoAffectsRows = sunk.alsoAffectsRows
        if (sunk && sunk.alsoAffects) ctx.alsoAffectsLog = sunk.alsoAffects
        if (sunk && sunk.firstPassSiteRows !== undefined) ctx.firstPassSiteRows = sunk.firstPassSiteRows
        if (sunk && sunk.firstPassSites) ctx.firstPassSitesLog = sunk.firstPassSites
        ctx.action = 'REVIEW'
        return State.DONE
      }

      const judgeNotes = ctx.reviewText!.match(/<!--\s*JUDGE_NOTES:([\s\S]*?)-->/)
      if (judgeNotes) {
        console.log(`  Judge notes (stripped from comment): ${judgeNotes[1].trim()}`)
      }

      // Apply cleanup in stages and log what each removes, so we can confirm cleanup
      // never over-eats (a large cut from anything but preamble is a red flag)
      const raw = ctx.reviewText!
      const s1 = stripPreviousFooter(raw)
      const s2 = stripDeltaStats(s1)
      const s3 = stripJudgeNotes(s2)
      const s4 = stripPreamble(s3)
      const cleaned = stripJenkinsMeta(s4)
      const cuts = [
        ['footer', raw.length - s1.length],
        ['delta-stats', s1.length - s2.length],
        ['judge-notes', s2.length - s3.length],
        ['preamble', s3.length - s4.length],
        ['jenkins', s4.length - cleaned.length],
      ].filter(([, n]) => (n as number) > 0).map(([name, n]) => `${name} -${n}`)
      if (cuts.length) {
        console.log(`  Cleanup removed ${raw.length - cleaned.length} chars (${raw.length} → ${cleaned.length}): ${cuts.join(', ')}`)
      }
      if (!cleaned.trim() || isNoChange(cleaned)) {
        console.log('  Review text empty or NO_CHANGE after cleanup — skipping post')
        ctx.action = 'NO_CHANGE'
        ctx.skipReason = 'Review text empty or NO_CHANGE after cleanup'
        return State.SKIP
      }

      // Cut guard: a complete review ends with its final mandatory section. The judge
      // path ends with "Merge Confidence"; the reviewer-only path ends with "Unresolved
      // Questions". A truncated model response (valid JSON envelope, cut string value)
      // slips past the max_tokens guard — this catches it so we never post a half-review.
      const judged = ctx.judgeUsage !== undefined
      const tailOk = judged
        ? parseVerdictScore(cleaned) !== null
        : /^#{1,4}\s*Unresolved Questions\b/im.test(cleaned)
      if (!tailOk) {
        throw new Error(`Review appears truncated — missing ${judged ? 'Merge Confidence' : 'Unresolved Questions'} section; refusing to post a partial review`)
      }

      // Deterministic TODO/FIXME/HACK scan of added lines — reliably catches breadcrumbs
      const todos = config.review.todoScan ? scanTodos(ctx.filteredDiff!) : []
      let todoSection = ''
      if (todos.length > 0) {
        console.log(`  Found ${todos.length} TODO/FIXME/HACK marker(s) in added lines`)
        todoSection = '\n\n### TODOs Introduced\n' + todos.map(t => `- \`${t.file}:${t.line}\` — ${t.text}`).join('\n')
      }

      const commitShort = ctx.prInfo!.sourceCommit.slice(0, 12)
      const footer = buildReviewFooter(config.agentIdentity, config.anthropic.model, promptLabel(ctx.prompt!), ctx.reviewNumber, commitShort, getBuildCommit(), getJobUrl())
      // Only the posted comment is severity-ordered; a judged bundle has no render closure and its merge already sorts by severity.
      const judgedRender = ctx.renderJudged
      const reviewObject = ctx.reviewObject
      const base = judgedRender
        ? orderPosted(cleaned, ctx.judgedFindings ?? [], order => judgedRender(new Map(), order))
        : !judged && reviewObject ? orderPosted(cleaned, reviewObject.findings, order => renderReview(reviewObject, { order })) : { text: cleaned }
      const renderMerged = ctx.renderMerged
      const shape = judgedRender ? { findings: ctx.judgedFindings ?? [], render: (order: readonly number[] | undefined, p?: PostedOpts) => judgedRender(new Map(), order, undefined, p) }
        : renderMerged && reviewObject ? { findings: reviewObject.findings, render: (_order: readonly number[] | undefined, p?: PostedOpts) => renderMerged(p) }
        : !judged && reviewObject ? { findings: reviewObject.findings, render: (order: readonly number[] | undefined, p?: PostedOpts) => renderReview(reviewObject, { order, posted: p }) } : undefined
      const posted: PostedFindings = shape ? postFindings({ base, plain: cleaned, ...shape, markup: markupOf(ctx.adapter), previous: ctx.previousReviews ?? [] }) : base
      ctx.findingFormatFallback = posted.fallback
      const postedOpts = posted.posted
      let body = posted.text
      const sectionBlocks = finalizeRunSections(ctx, false)
      const sectionsText = sectionBlocks.length ? `\n\n${renderBlocks(sectionBlocks)}` : ''
      // After every guard and parser has read the plain text, so no reviewText consumer ever sees a block.
      if (config.judge.suggestedFixes && judgedRender) {
        const composed = composeSuggestedFixes(ctx.judgedFindings ?? [], s => judgedRender(s, posted.order, undefined, postedOpts), body, COMMENT_BUDGET - todoSection.length - footer.length - sectionsText.length, (s, fixFree) => judgedRender(s, posted.order, fixFree, postedOpts))
        body = composed.text
        const dropped = ctx.proposalsDropped
        ctx.suggestedFixes = dropped ? { ...composed.stats, dropped } : composed.stats
        const { rendered, rejected, skipped } = composed.stats
        console.log(`  Suggested fixes: ${rendered} rendered, ${rejected} rejected${dropped ? `, ${dropped} dropped by the sanitizer` : ''}${skipped ? `, all skipped (${skipped})` : ''}`)
      }
      const comment = body + sectionsText + todoSection + footer

      if (ctx.dryRun) {
        console.log('\n=== DRY RUN — Review output (not posted) ===\n')
        console.log(comment)
        console.log('\n=== End of review ===\n')
      } else {
        // Pre-post dedup: re-fetch reviews to catch concurrent runs that posted while we were working
        if (ctx.force === 'off') {
          const freshReviews = await ctx.adapter.getPreviousReviewComments(ctx.prId)
          const alreadyReviewed = freshReviews.filter(r => !isContentFilterNotice(r.body)).some(r => {
            const footerHash = extractCommitHash(r.body)
            warnOnHashDisagreement(ctx.prId, r.body, footerHash)
            return footerHash === commitShort
          })
          if (alreadyReviewed) {
            console.log(`  Commit ${commitShort} already reviewed by another run — skipping post`)
            ctx.action = 'DEDUP_SKIP'
            ctx.skipReason = 'Another agent run already reviewed this commit (race condition avoided)'
            // Nothing is posted, so the record must not report composed blocks as rendered.
            ctx.suggestedFixes = undefined
            ctx.findingFormatFallback = undefined
            markHeadChecked(ctx)
            return State.SKIP
          }
        }
        console.log('Posting review comment...')
        noteResult(ctx, 'review', await ctx.adapter.postComment(ctx.prId, comment))
        markSectionsPosted(ctx)
        markHeadChecked(ctx)
        console.log('Done. Review posted to PR.\n')
      }
      ctx.action = ctx.reviewNumber > 1 ? 'RE_REVIEW' : 'REVIEW'
      return State.DONE
    }

    case State.POST_FILTER_NOTICE: {
      const commitShort = ctx.prInfo!.sourceCommit.slice(0, 12)
      const comment = CONTENT_FILTER_NOTICE + buildReviewFooter(config.agentIdentity, config.anthropic.model, promptLabel(ctx.prompt!), ctx.reviewNumber, commitShort, getBuildCommit(), getJobUrl())
      ctx.action = 'SKIP'
      ctx.skipReason = CONTENT_FILTER_SKIP_REASON
      if (ctx.dryRun) {
        console.log('\n=== DRY RUN — Content-filter notice (not posted) ===\n')
        console.log(comment)
        console.log('\n=== End of notice ===\n')
        return State.SKIP
      }
      if (ctx.force === 'off') {
        const fresh = await ctx.adapter.getPreviousReviewComments(ctx.prId)
        if (fresh.some(r => extractCommitHash(r.body) === commitShort)) {
          console.log(`  Commit ${commitShort} already reviewed by another run — skipping the notice`)
          ctx.action = 'DEDUP_SKIP'
          ctx.skipReason = 'Another agent run already covered this commit (race condition avoided)'
          markHeadChecked(ctx)
          return State.SKIP
        }
      }
      noteResult(ctx, 'review', await ctx.adapter.postComment(ctx.prId, comment))
      markHeadChecked(ctx)
      console.log('  Content-filter notice posted.')
      return State.SKIP
    }

    case State.SKIP: {
      console.log(`\nSkipping: ${ctx.skipReason}`)
      return State.DONE
    }

    default:
      return State.DONE
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export async function review(adapter: VCSAdapter, prId: string, dryRun = false, promptPath?: string, force: 'off' | 'clean' | 're-review' = 'off', logUsage = false, repoSlug = '', outcomeSink?: OutcomeSink, trigger?: TriggerInfo, checkedCommit?: string): Promise<UsageRecord | null> {
  console.log(`\nStarting review for PR #${prId}`)

  const startTime = Date.now()
  const ctx: ReviewContext = {
    adapter, prId, dryRun, promptPath, force, logUsage, repoSlug, outcomeSink, trigger, checkedCommit, startTime,
    inline: selectInlineEngine(adapter, outcomeSink),
    usage: { input_tokens: 0, output_tokens: 0, cache_read: 0, cache_write: 0 },
    remainderRequests: [],
    estimatedInputTokens: 0,
    action: 'ERROR',
    reviewNumber: 0,
  }

  let error: { type: string; message: string; status: number | null } | null = null

  try {
    let state = State.CHECK_TRIGGER
    while (state !== State.DONE) {
      state = ctx.inline ? await ctx.inline.step(state, ctx, { transition, markHeadChecked, narrowTargetMergeDelta }) : await transition(state, ctx)
    }
  } catch (err: unknown) {
    ctx.action = 'ERROR'
    const e = err as Error & { status?: number; usage?: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number; cost_usd?: number; reasoning_tokens?: number } }
    // A truncated response carries its usage — fold it in so the record shows the real token spend
    // (often large: that is why it truncated) instead of zeros.
    if (e.usage) {
      addUsage(ctx, e.usage)
      ;(ctx.remainderRequests ??= []).push({ usage: e.usage, model: ctx.failedModel ?? config.anthropic.model })
    }
    const where = describeHttpError(err)
    error = {
      type: e.constructor.name,
      message: where ? `${e.message} [${where}]` : e.message,
      status: e.status ?? null,
    }
  }

  const record = buildUsageRecord(ctx, Date.now() - startTime, error)
  console.log(`\n=== Usage ===\n${JSON.stringify(record, null, 2)}`)
  const tokenLine = tokenSummaryLine(record)
  if (tokenLine) console.log(tokenLine)

  if (logUsage) {
    logUsageRecord(record)
  }

  if (error) throw new Error(error.message)

  return record
}
