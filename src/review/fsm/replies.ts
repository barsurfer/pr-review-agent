import { config } from '../../config.js'
import { ContentFilterError, type LLMUsage } from '../../llm/shared.js'
import { runCommentResponse } from '../client.js'
import { spaceLists, buildReplyFooter } from '../formatter.js'
import { addUsage, refuseCall } from '../bundled.js'
import { REPLY_DECLINED_TEXT } from '../content-filter.js'
import { getJobUrl, noteResult } from '../usage.js'
import { recordTokenCall } from '../token-metrics.js'
import { State } from '../types.js'
import type { ReviewContext } from '../types.js'
import { replyModeFor } from '../reply-mode.js'
import { errorText } from './shared.js'
import { supersedeBoundary, dropRepliesDirectedElsewhere, questionsForAgent, agentRepliesAfter } from './reply-filter.js'
import type { FsmBlock } from './block.js'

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

const STATES = [State.CHECK_REPLIES, State.POST_REPLY_LIMIT_NOTE, State.RESPOND_TO_REPLIES] as const
type Owned = typeof STATES[number]

export class RepliesBlock implements FsmBlock {
  readonly states = STATES

  async run(state: Owned, ctx: ReviewContext): Promise<State> {
    switch (state) {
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

    default: {
      const unhandled: never = state
      throw new Error(`RepliesBlock does not own state ${State[unhandled]}`)
    }
    }
  }
}
