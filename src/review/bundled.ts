// ---------------------------------------------------------------------------
// Bundled review — map (reviewer + judge per bundle) then reduce (merge + dedupe)
// ---------------------------------------------------------------------------

import { config } from '../config.js'
import { breadthPass } from './breadth-pass.js'
import { fetchContext, type FileContext } from '../context/fetcher.js'
import { runReview, runJudge, priorStatusAddon, type ConfirmInput } from './client.js'
import { ContentFilterError } from '../llm/shared.js'
import { noteContentFilter } from './content-filter.js'
import type { JudgeOptions } from './judge-decisions.js'
import { planBundles, splitDiffByFile, estimateTokens as tok } from './bundler.js'
import { parseReviewMarkdown, mergeReviews, type BundleReview } from './aggregate.js'
import { countFindings, isNoChange } from './formatter.js'
import { isContextLengthError, shownLength } from './parsers.js'
import type { ReviewContext, PassCall, StageUsage } from './types.js'
import type { LLMUsage } from '../llm/shared.js'
import { estimateCost, estimateAttemptsCost } from './usage.js'
import { callEnd, recordTokenCall } from './token-metrics.js'

// The chars/4 estimate under-counts code-heavy diffs; packing to 85% keeps real usage under the cap.
const FIT_RATIO = 0.85
// Below this share of the budget a bundle would hold almost no diff, so the fixed overhead (prompt, history) is the problem.
const MIN_DIFF_SHARE = 0.1
const BUNDLE_NOTE_RESERVE_CHARS = 1500

// A legacy_pr fallback keeps ctx.inline set but runs the legacy flow, which must stay unchanged.
export const inlineActive = (ctx: ReviewContext): boolean => ctx.inline?.record?.().active === true

export const inlineCompact = (ctx: ReviewContext): boolean => ctx.inline?.compact === true

export type BundledOutcome = { ok: true } | { ok: false; reason: string; filtered?: true }

// Whatever the provider billed for the refused request joins the run before the call is recorded as a filter event.
export function refuseCall(ctx: ReviewContext, stage: string, err: ContentFilterError, model: string, bundle?: number): void {
  if (err.usage) {
    addUsage(ctx, err.usage)
    ;(ctx.remainderRequests ??= []).push({ usage: err.usage, model })
  }
  noteContentFilter(ctx, stage, err, bundle)
}

export async function runBundledReview(ctx: ReviewContext, maxInputTokens: number): Promise<BundledOutcome> {
  const prInfo = ctx.prInfo!
  const hist = [...(ctx.previousReviews ?? []), ...(ctx.replies ?? [])].reduce((n, r) => n + r.body.length, 0) + (ctx.inline?.prior?.block.length ?? 0)
  const fixed = tok(ctx.prompt!.content.length + BUNDLE_NOTE_RESERVE_CHARS + prInfo.title.length + (prInfo.description?.length ?? 0) + hist)
  const target = Math.floor(maxInputTokens * FIT_RATIO)
  const diffBudget = target - fixed
  if (diffBudget < maxInputTokens * MIN_DIFF_SHARE) {
    return { ok: false, reason: `Fixed prompt/history overhead (~${fixed.toLocaleString()} tokens) leaves no room for diff within the input budget (${maxInputTokens.toLocaleString()})` }
  }

  const diffByFile = splitDiffByFile(ctx.filteredDiff!)
  const deltaByFile = ctx.deltaDiff ? splitDiffByFile(ctx.deltaDiff) : new Map<string, string>()
  const numbered = config.review.lineNumbers
  const units = [...diffByFile].map(([path, text]) => ({ path, tokens: tok(shownLength(text, numbered) + shownLength(deltaByFile.get(path) ?? '', numbered)) }))
  const plan = planBundles(units, diffBudget)

  if (!plan.bundles.length) return { ok: false, reason: 'No file fits a single bundle within the input budget' }
  const maxBundles = config.review.maxBundles
  if (maxBundles > 0 && plan.bundles.length > maxBundles) {
    return { ok: false, reason: `Needs ${plan.bundles.length} bundles, exceeds MAX_BUNDLES (${maxBundles})` }
  }
  console.log(`  Bundled review: ${plan.bundles.length} bundle(s), ${plan.oversized.length} oversized file(s) unreviewed (budget ~${diffBudget.toLocaleString()} tokens of diff each)`)

  const reviews: BundleReview[] = []
  const unreviewed = plan.oversized.map(u => u.path)
  let anyOverflow = false
  let incoherent = false
  let declined = 0
  const judgeScores: NonNullable<ReviewContext['judgeScores']> = []
  const judgeUsage: { input_tokens: number; output_tokens: number; cost_usd?: number } = { input_tokens: 0, output_tokens: 0 }
  const judgeRequests: StageUsage[] = []
  let judged = false
  const sanity = { retried: false, degenerate_after_retry: false, reasons: [] as string[] }
  const deltaStats = { resolved: 0, still_open: 0, new_findings: 0 }
  const priorStatus: NonNullable<ReviewContext['priorStatus']> = []
  let sawDelta = false

  for (const [i, bundle] of plan.bundles.entries()) {
    console.log(`\nBundle ${i + 1}/${plan.bundles.length}: ${bundle.label} (~${bundle.tokens.toLocaleString()} tokens)`)
    const inBundle = new Set(bundle.files)
    const diff = bundle.files.map(f => diffByFile.get(f)).join('')
    const delta = ctx.deltaDiff ? bundle.files.map(f => deltaByFile.get(f) ?? '').join('') : ''

    let room = target - fixed - bundle.tokens
    const contexts: FileContext[] = []
    if (room > 0) {
      const fetched = await fetchContext(ctx.adapter, ctx.changedFiles!.filter(f => inBundle.has(f.path)), prInfo.sourceCommit, diff, config.context.maxFiles, config.context.maxFileLines)
      for (const c of fetched) {
        const t = tok(shownLength(c.content, numbered))
        if (t > room) continue
        contexts.push(c)
        room -= t
      }
    }

    ctx.stageEstimates = { ...ctx.stageEstimates, review: { tokens: target - room, parts: { overhead: fixed, diff: bundle.tokens, files: target - fixed - bundle.tokens - room, file_count: contexts.length } } }
    ctx.bundleIndex = i + 1

    let content = ctx.prompt!.content
    if (config.review.maxFindings > 0) {
      content += `\n\n## FINDINGS LIMIT\nReport at most ${config.review.maxFindings} findings, prioritized by severity and impact. If more exist, include only the most important and omit the rest.`
    }
    content += `\n\n## BUNDLED REVIEW\nThis PR is too large for one pass. You are reviewing bundle ${i + 1} of ${plan.bundles.length}; the diff contains only: ${bundle.files.slice(0, 40).join(', ')}${bundle.files.length > 40 ? ', ...' : ''}. Review only these files and do not flag code you cannot see. Leave \`can_be_split\` empty.`

    const prior = ctx.inline?.priorFor(bundle.files)
    const claimIds = prior ? ctx.inline?.claimIdsFor?.(bundle.files) ?? [] : []
    const crossFile = config.review.compactCrossFileFixes
    if (claimIds.length > 0) content += priorStatusAddon(crossFile)
    // Padding (false, undefined) keeps `prior` at argument 16 without enabling the recommendation or cache.
    const inlineTail: [boolean?, { schema: Record<string, unknown>; sessionId?: string }?, { block: string }?, (readonly string[])?, boolean?] = prior ? (claimIds.length > 0 ? (crossFile ? [false, undefined, prior, claimIds, true] : [false, undefined, prior, claimIds]) : [false, undefined, prior]) : []

    // Same backstop as CALL_MODEL: the chars/4 estimate can under-count, so on a context-length
    // rejection drop this bundle's file contexts and retry diff-only; if the diff alone won't fit,
    // leave the bundle unreviewed (surfaced under Unresolved Questions) rather than fail the PR.
    let bundleContexts = contexts
    let refusal: ContentFilterError | undefined
    const result = await (async () => {
      for (;;) {
        try {
          const answer = await runReview(
            config.llmApiKey, config.anthropic.model, config.anthropic.maxRetries, config.anthropic.maxTokens, config.review.effort,
            prInfo, diff, bundleContexts, { ...ctx.prompt!, content }, ctx.previousReviews ?? [], ctx.replies ?? [], delta,
            config.review.lineNumbers, ...inlineTail,
          )
          recordPassCall(ctx, 'review', config.anthropic.maxTokens, undefined, answer.usage)
          return answer
        } catch (err: unknown) {
          recordPassCall(ctx, 'review', config.anthropic.maxTokens, undefined, (err as { usage?: LLMUsage }).usage, err)
          if (err instanceof ContentFilterError && !ctx.outcomeSink) {
            refusal = err
            return null
          }
          if (!isContextLengthError(err)) throw err
          if (bundleContexts.length === 0) return null
          console.warn(`  Bundle ${i + 1} exceeded the model context — dropping file contexts, retrying diff-only`)
          bundleContexts = []
          ctx.stageEstimates = { ...ctx.stageEstimates, review: { tokens: null, contexts_dropped: true } }
        }
      }
    })()
    if (refusal) {
      refuseCall(ctx, 'review', refusal, config.anthropic.model, i + 1)
      declined++
      continue
    }
    if (!result) {
      console.warn(`  Bundle ${i + 1} (${bundle.label}) could not be reviewed within the model context — leaving its files unreviewed`)
      unreviewed.push(...bundle.files)
      anyOverflow = true
      continue
    }
    addUsage(ctx, result.usage)
    ;(ctx.remainderRequests ??= []).push({ usage: result.usage, model: config.anthropic.model })
    if (result.review?.no_change || isNoChange(result.text)) {
      if (result.review?.no_change !== true || (result.review?.findings?.length ?? 0) > 0) incoherent = true
      console.log('  Reviewer: NO_CHANGE for this bundle')
      continue
    }
    if (result.priorStatus) priorStatus.push(...(crossFile ? result.priorStatus.map(p => ({ ...p, bundle: bundle.files })) : result.priorStatus))
    // A widened prior block lists foreign rows the reviewer may or may not have counted, so count only this bundle's own rows then.
    const foreign = new Set(ctx.inline?.outsideIdsFor?.(bundle.files) ?? [])
    const ownOpen = foreign.size > 0 && result.priorStatus ? result.priorStatus.filter(p => !foreign.has(p.id) && p.status === 'still_open').length : undefined
    if (result.review?.delta_stats) {
      sawDelta = true
      deltaStats.resolved += result.review.delta_stats.resolved
      deltaStats.still_open += ownOpen ?? result.review.delta_stats.still_open
      deltaStats.new_findings += result.review.delta_stats.new_findings
    }

    let text = result.text
    const found = result.review ? countFindings(result.review) : { high: 0, medium: 0, low: 0 }
    console.log(`  Reviewer findings: ${found.high}H / ${found.medium}M / ${found.low}L`)
    const confirm = result.priorStatus || (crossFile && result.review) ? ctx.inline?.confirmFor?.({ priorStatus: result.priorStatus, candidates: result.review?.findings ?? [], files: bundle.files }) : undefined
    if (config.judge.model && result.review && found.high + found.medium + found.low > 0) {
      // Shown-context anchors need per-pass provenance a bundle does not carry, so only the quality flag is forwarded here.
      const open = ctx.inline?.judgeOpenFor?.(bundle.files)
      const quality: JudgeOptions | undefined = inlineCompact(ctx) ? { ...(config.judge.quality ? { quality: true } : {}), compactText: true } : config.judge.quality ? { quality: true } : undefined
      const judgeTail: [number?, JudgeOptions?, { block: string }?, (boolean | 'undecided')?, ConfirmInput?] = inlineActive(ctx) ? (inlineCompact(ctx) ? [undefined, quality, open, 'undecided', confirm] : [undefined, quality, open, true]) : open ? [undefined, quality, open] : quality ? [undefined, quality] : []
      let judgeRefused = false
      try {
        const verdict = await runJudge(
          config.llmApiKey, config.judge.model, config.judge.maxRetries, config.anthropic.maxTokens, config.judge.effort,
          diff, result.review, config.judge.fileContext ? bundleContexts : [], config.judge.policy, config.review.lineNumbers,
          ...judgeTail,
        )
        addUsage(ctx, verdict.usage)
        judgeRequests.push(verdict.usage)
        // An error exit never sets ctx.judgeUsage, so until the loop completes the judge call stays in the remainder.
        ;(ctx.remainderRequests ??= []).push({ usage: verdict.usage, model: config.judge.model })
        judgeUsage.input_tokens += verdict.usage.input_tokens
        judgeUsage.output_tokens += verdict.usage.output_tokens
        if (verdict.usage.cost_usd !== undefined) judgeUsage.cost_usd = (judgeUsage.cost_usd ?? 0) + verdict.usage.cost_usd
        judgeScores.push(...(verdict.scores ?? []))
        if (confirm) ctx.inline?.noteConfirmations?.(confirm.ids, verdict.confirmations ?? [])
        if (verdict.retryRefusal) noteContentFilter(ctx, 'judge', verdict.retryRefusal, i + 1)
        if (verdict.sanity) {
          sanity.retried ||= verdict.sanity.retried
          sanity.degenerate_after_retry ||= verdict.sanity.degenerate_after_retry
          sanity.reasons.push(...verdict.sanity.reasons.filter(r => !sanity.reasons.includes(r)))
        }
        text = verdict.text
        judged = true
        ctx.judgeStatus = 'succeeded'
        ctx.judgePromptHash = verdict.promptHash
        recordPassCall(ctx, 'judge', config.anthropic.maxTokens, undefined, verdict.usage)
      } catch (err: unknown) {
        ctx.judgeStatus = 'failed'
        recordPassCall(ctx, 'judge', config.anthropic.maxTokens, undefined, (err as { usage?: LLMUsage }).usage, err)
        if (err instanceof ContentFilterError && !ctx.outcomeSink) {
          refuseCall(ctx, 'judge', err, config.judge.model, i + 1)
          declined++
          judgeRefused = true
        } else if (!ctx.outcomeSink) throw err
        if (!judgeRefused) console.warn(`  Bundle ${i + 1} judge failed (${(err as Error).message}) — proceeding with unjudged reviewer findings`)
      }
      if (judgeRefused) continue
    }
    reviews.push({ label: bundle.label, parsed: parseReviewMarkdown(text) })
  }
  ctx.bundleIndex = undefined
  ctx.remainderRequests = ctx.remainderRequests?.filter(r => !judgeRequests.includes(r.usage))

  ctx.declinedBundles = declined || undefined
  if (priorStatus.length > 0) ctx.priorStatus = priorStatus

  if (!reviews.length) {
    if (declined > 0) return { ok: false, reason: 'every bundle was declined by the content filter', filtered: true }
    // An overflowed bundle was never reviewed — that is not NO_CHANGE; skip honestly rather than emit a false sentinel a first review would throw on.
    if (anyOverflow) return { ok: false, reason: `A bundle exceeded the model context — ${unreviewed.length} file(s) left unreviewed` }
    ctx.reviewText = 'NO_CHANGE'
    ctx.bundleUncertain = unreviewed.length > 0 || incoherent
    return { ok: true }
  }

  const merged = mergeReviews(reviews, unreviewed, declined > 0)
  ctx.reviewText = merged.markdown
  ctx.renderMerged = posted => mergeReviews(reviews, unreviewed, declined > 0, posted).markdown
  ctx.reviewObject = sawDelta ? { ...merged.object, delta_stats: deltaStats } : merged.object
  ctx.bundleCount = plan.bundles.length
  if (judged) {
    ctx.judgeUsage = judgeUsage
    ctx.judgeRequests = judgeRequests
    if (sanity.retried) ctx.judgeSanity = sanity
    ctx.judgeScores = judgeScores
  }
  console.log(`\nMerged ${reviews.length} bundle review(s): ${merged.object.findings.length} finding(s) after dedupe`)
  ctx.bundleUncertain = unreviewed.length > 0 || incoherent || declined > 0
  return { ok: true }
}

export function recordPassCall(ctx: ReviewContext, stage: string, maxTokens: number, limitMs: number | undefined, usage?: Partial<LLMUsage>, err?: unknown, passEffort?: string): void {
  const end = callEnd(err)
  if (err !== undefined) ctx.failedModel = passModel(ctx, stage)
  // An aborted stream's usage is a start-of-message snapshot, so its output count would read as a real ~1-token answer.
  const counted = end === 'aborted_time' ? undefined : usage
  ;(ctx.passCalls ??= []).push({
    stage, end, max_tokens: maxTokens, output_tokens: counted?.output_tokens ?? null, reasoning_tokens: counted?.reasoning_tokens ?? null, limit_ms: limitMs ?? null,
    ...(config.review.promptCache ? cacheCallFields(ctx, stage, counted) : {}),
    ...(passEffort !== undefined ? { pass_effort: passEffort, final_reasoning_tokens: counted?.final_reasoning_tokens ?? null } : {}),
  })
  recordTokenCall(ctx, stage, passModel(ctx, stage), usage, err)
}

function passModel(ctx: ReviewContext, stage: string): string {
  if (stage === 'judge' || stage.startsWith('lens_judge:')) return config.judge.model
  if (stage === 'breadth') return ctx.breadthModel || breadthPass().model
  if (stage.startsWith('lens:')) return config.lenses.model || config.anthropic.model
  return config.anthropic.model
}

function cacheCallFields(ctx: ReviewContext, stage: string, u: Partial<LLMUsage> | undefined): Pick<PassCall, 'input_tokens' | 'cache_read_tokens' | 'cache_write_tokens' | 'cost_usd'> {
  if (u?.input_tokens === undefined) return { input_tokens: null, cache_read_tokens: null, cache_write_tokens: null, cost_usd: null }
  const read = u.cache_read_input_tokens ?? 0
  const write = u.cache_creation_input_tokens ?? 0
  const cost = u.cost_usd ?? (u.attempts ? estimateAttemptsCost(u.attempts, passModel(ctx, stage)) : estimateCost({ input: u.input_tokens, output: u.output_tokens ?? 0, cache_read: read, cache_write: write }, passModel(ctx, stage)))
  return { input_tokens: u.input_tokens, cache_read_tokens: read, cache_write_tokens: write, cost_usd: cost }
}

export function addUsage(ctx: ReviewContext, u: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number; cost_usd?: number; reasoning_tokens?: number }): void {
  ctx.usage.input_tokens += u.input_tokens
  ctx.usage.output_tokens += u.output_tokens
  ctx.usage.cache_read += u.cache_read_input_tokens ?? 0
  ctx.usage.cache_write += u.cache_creation_input_tokens ?? 0
  if (u.cost_usd !== undefined) ctx.usage.cost_usd = (ctx.usage.cost_usd ?? 0) + u.cost_usd
  if (u.reasoning_tokens) ctx.usage.reasoning = (ctx.usage.reasoning ?? 0) + u.reasoning_tokens
}
