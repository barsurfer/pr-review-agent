import { config } from '../../config.js'
import { ContentFilterError, type LLMUsage } from '../../llm/shared.js'
import { runJudge, type JudgeResult, type ConfirmInput } from '../client.js'
import { buildShownSource } from '../shown-anchors.js'
import type { JudgeOptions } from '../judge-decisions.js'
import { LENS_REGISTRY } from '../lenses.js'
import { makeRoute, type OpenAnchor } from '../lens-sections.js'
import { countFindings, hasReplyFooter } from '../formatter.js'
import { addUsage, recordPassCall, refuseCall, inlineActive, inlineCompact } from '../bundled.js'
import { noteContentFilter } from '../content-filter.js'
import { hadFindings } from '../../render/finding-format.js'
import { estimateAttemptsCost } from '../usage.js'
import { headMatches } from '../checked-commit.js'
import { State } from '../types.js'
import type { ReviewContext } from '../types.js'
import { markHeadChecked, errorText, hiBench, finalizeRunSections } from './shared.js'
import { supersedeBoundary, dropRepliesDirectedElsewhere, questionsForAgent, agentRepliesAfter } from './reply-filter.js'
import { stageUsage } from './pass-runtime.js'
import type { FsmBlock } from './block.js'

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

const STATES = [State.JUDGE_REVIEW] as const
type Owned = typeof STATES[number]

export class JudgeBlock implements FsmBlock {
  readonly states = STATES

  async run(state: Owned, ctx: ReviewContext): Promise<State> {
    switch (state) {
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

    default: {
      const unhandled: never = state
      throw new Error(`JudgeBlock does not own state ${State[unhandled]}`)
    }
    }
  }
}
