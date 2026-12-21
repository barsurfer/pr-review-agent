import { config } from '../../config.js'
import { filterDiff, countChangedLines, isPathExcluded } from '../parsers.js'
import { ignoredCommentAuthor } from '../trigger.js'
import { State } from '../types.js'
import type { ReviewContext } from '../types.js'
import { PrTooLargeError } from '../../vcs/adapter.js'
import { forced } from './shared.js'
import type { FsmBlock } from './block.js'

const STATES = [State.CHECK_TRIGGER, State.FETCH_PR_INFO, State.CHECK_BRANCHES, State.FETCH_DIFF, State.CHECK_THRESHOLDS] as const
type Owned = typeof STATES[number]

export class IntakeBlock implements FsmBlock {
  readonly states = STATES

  async run(state: Owned, ctx: ReviewContext): Promise<State> {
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

    default: {
      const unhandled: never = state
      throw new Error(`IntakeBlock does not own state ${State[unhandled]}`)
    }
    }
  }
}
