import { config } from '../../config.js'
import { breadthPass } from '../breadth-pass.js'
import { contextWindowFor } from '../../llm/context-window.js'
import { DeadlineAbortError, ContentFilterError } from '../../llm/shared.js'
import { runBreadth, runSharedPass, findingsOutputSchema, sanitizeFirstPassSites, type SiteDropReason } from '../client.js'
import { buildShownSource } from '../shown-anchors.js'
import { candidateId } from '../judge-decisions.js'
import { fileCoverage, prioritizeUntouched, breadthSystemPrompt, breadthBriefing, breadthOverlay, flaggedFiles, findingsInFiles, secondLookSystemPrompt, secondLookBriefing, secondLookOverlay, secondLookFilesBriefing } from '../breadth.js'
import { parseLensList, resolvePlacements } from '../lenses.js'
import { splitDiffByFile } from '../bundler.js'
import { defaultTokenEstimator } from '../token-estimator.js'
import { normalizeFindingPath, type FirstPassSite } from '../findings-output.js'
import { isContextLengthError, shownLength } from '../parsers.js'
import type { ReviewFinding } from '../formatter.js'
import { addUsage, recordPassCall } from '../bundled.js'
import { noteContentFilter } from '../content-filter.js'
import { State } from '../types.js'
import type { ReviewContext } from '../types.js'
import { hiBench, fpSites } from './shared.js'
import { extraPassMaxTokens, spentUsage, passStopAtSeconds, passTimeLeftMs, withPassDeadline, stageUsage, sharedPrefix, hasCallUsage, callUsageOf, passEffortSent, effortPass, cachedOrUncached, cachedEstimate } from './pass-runtime.js'
import type { FsmBlock } from './block.js'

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

const STATES = [State.BREADTH_REVIEW, State.SECOND_LOOK] as const
type Owned = typeof STATES[number]

export class ExtraPassesBlock implements FsmBlock {
  readonly states = STATES

  async run(state: Owned, ctx: ReviewContext): Promise<State> {
    switch (state) {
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

    default: {
      const unhandled: never = state
      throw new Error(`ExtraPassesBlock does not own state ${State[unhandled]}`)
    }
    }
  }
}
