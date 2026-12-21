import { config } from '../../config.js'
import { contextWindowFor } from '../../llm/context-window.js'
import { DeadlineAbortError, ContentFilterError, type LLMUsage } from '../../llm/shared.js'
import { runLens, runSharedPass, findingsOutputSchema } from '../client.js'
import { buildShownSource } from '../shown-anchors.js'
import { isNumericLines } from '../judge-decisions.js'
import { SHOWN_LINE_CLAUSE, type LensStatus } from '../breadth.js'
import { activeLenses, resolvePlacements, lensSystemPrompt, lensBriefing, lensOverlay, type Lens } from '../lenses.js'
import { intakeSection, placeAsFinding, addedByFile } from '../lens-sections.js'
import { judgeSection, sectionJudgeRequest } from '../section-judge.js'
import { exceptionsOf } from '../../prompt/exceptions.js'
import { defaultTokenEstimator } from '../token-estimator.js'
import { normalizeFindingPath, parseLineRange } from '../findings-output.js'
import { isContextLengthError } from '../parsers.js'
import type { ReviewFinding } from '../formatter.js'
import { addUsage, recordPassCall, refuseCall, inlineActive } from '../bundled.js'
import { noteContentFilter } from '../content-filter.js'
import { estimateAttemptsCost } from '../usage.js'
import { State } from '../types.js'
import type { ReviewContext, LensRun } from '../types.js'
import { hiBench } from './shared.js'
import { extraPassMaxTokens, spentUsage, passStopAtSeconds, passTimeLeftMs, withPassDeadline, stageUsage, sharedPrefix, hasCallUsage, callUsageOf, passEffortSent, effortPass, cachedOrUncached, cachedEstimate } from './pass-runtime.js'
import type { FsmBlock } from './block.js'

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

const STATES = [State.LENS_REVIEW] as const
type Owned = typeof STATES[number]

export class LensBlock implements FsmBlock {
  readonly states = STATES

  async run(state: Owned, ctx: ReviewContext): Promise<State> {
    switch (state) {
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

    default: {
      const unhandled: never = state
      throw new Error(`LensBlock does not own state ${State[unhandled]}`)
    }
    }
  }
}
