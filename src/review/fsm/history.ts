import { config } from '../../config.js'
import { filterDiff, countChangedLines } from '../parsers.js'
import { extractCommitHash } from '../formatter.js'
import { isContentFilterNotice } from '../content-filter.js'
import { headMatches } from '../checked-commit.js'
import { outsideSections, changedPrFiles, narrowDelta, readableDiff, sameHead, diffPaths } from '../target-merge.js'
import { State } from '../types.js'
import { adapterIsCompactOnly, continueInline, hasCompactSeam, isProbeCandidate } from '../../inline/engine.js'
import type { ReviewContext } from '../types.js'
import { forced, markHeadChecked, errorText, warnOnHashDisagreement } from './shared.js'
import type { FsmBlock } from './block.js'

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

const STATES = [State.CHECK_PREVIOUS_REVIEWS] as const
type Owned = typeof STATES[number]

export class HistoryBlock implements FsmBlock {
  readonly states = STATES

  async run(state: Owned, ctx: ReviewContext): Promise<State> {
    switch (state) {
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

    default: {
      const unhandled: never = state
      throw new Error(`HistoryBlock does not own state ${State[unhandled]}`)
    }
    }
  }
}
