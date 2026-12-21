import { createHash } from 'crypto'
import { config } from '../../config.js'
import { breadthPass } from '../breadth-pass.js'
import { contextWindowFor } from '../../llm/context-window.js'
import { takesSystemAfter, takesEffortAfter, baseModelId } from '../../llm/model-id.js'
import { ContentFilterError, type LLMUsage } from '../../llm/shared.js'
import { runReview, sharedOutputSchema, priorStatusAddon } from '../client.js'
import { fileCoverage } from '../breadth.js'
import { activeLenses } from '../lenses.js'
import { isContextLengthError } from '../parsers.js'
import { isNoChange } from '../formatter.js'
import { runBundledReview, addUsage, recordPassCall, refuseCall } from '../bundled.js'
import { hadFindings } from '../../render/finding-format.js'
import { State } from '../types.js'
import type { ReviewContext, PromptCacheLog, UncachedReason } from '../types.js'
import { markHeadChecked, hiBench, fpSites, finalizeRunSections } from './shared.js'
import { supersedeBoundary } from './reply-filter.js'
import { extraPassMaxTokens, passTimeLeftMs, stageUsage } from './pass-runtime.js'
import type { FsmBlock } from './block.js'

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

const STATES = [State.CALL_MODEL, State.CHECK_NO_CHANGE, State.BUNDLED_REVIEW] as const
type Owned = typeof STATES[number]

export class ReviewCallBlock implements FsmBlock {
  readonly states = STATES

  async run(state: Owned, ctx: ReviewContext): Promise<State> {
    switch (state) {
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

    default: {
      const unhandled: never = state
      throw new Error(`ReviewCallBlock does not own state ${State[unhandled]}`)
    }
    }
  }
}
