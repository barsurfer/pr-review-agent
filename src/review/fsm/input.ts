import { config } from '../../config.js'
import { contextWindowFor } from '../../llm/context-window.js'
import { loadPrompt } from '../../prompt/loader.js'
import { fetchContext } from '../../context/fetcher.js'
import { defaultTokenEstimator } from '../token-estimator.js'
import { shownLength } from '../parsers.js'
import { State } from '../types.js'
import type { EstimateBreakdown, ReviewContext } from '../types.js'
import { promptLabel } from './shared.js'
import type { FsmBlock } from './block.js'

const STATES = [State.LOAD_PROMPT, State.FETCH_CONTEXT, State.ESTIMATE_TOKENS] as const
type Owned = typeof STATES[number]

export class InputBlock implements FsmBlock {
  readonly states = STATES

  async run(state: Owned, ctx: ReviewContext): Promise<State> {
    switch (state) {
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

    default: {
      const unhandled: never = state
      throw new Error(`InputBlock does not own state ${State[unhandled]}`)
    }
    }
  }
}
