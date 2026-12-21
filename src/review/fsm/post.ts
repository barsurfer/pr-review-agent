import { config } from '../../config.js'
import { markSectionsPosted } from '../lens-sections.js'
import { renderBlocks } from '../section-render.js'
import { parseVerdictScore, scanTodos } from '../parsers.js'
import { buildReviewFooter, stripPreviousFooter, stripDeltaStats, stripJudgeNotes, stripJenkinsMeta, stripPreamble, isNoChange, extractCommitHash, renderReview, type PostedOpts } from '../formatter.js'
import { CONTENT_FILTER_NOTICE, CONTENT_FILTER_SKIP_REASON, isContentFilterNotice } from '../content-filter.js'
import { composeSuggestedFixes, COMMENT_BUDGET } from '../suggested-fix.js'
import { orderPosted } from '../posted-order.js'
import { postFindings, type PostedFindings } from '../posted-findings.js'
import { markupOf } from '../../render/markup.js'
import { getBuildCommit, getJobUrl, noteResult } from '../usage.js'
import { State } from '../types.js'
import type { ReviewContext } from '../types.js'
import { promptLabel, markHeadChecked, warnOnHashDisagreement, finalizeRunSections } from './shared.js'
import type { FsmBlock } from './block.js'

const STATES = [State.POST_REVIEW, State.POST_FILTER_NOTICE, State.SKIP] as const
type Owned = typeof STATES[number]

export class PostBlock implements FsmBlock {
  readonly states = STATES

  async run(state: Owned, ctx: ReviewContext): Promise<State> {
    switch (state) {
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

    default: {
      const unhandled: never = state
      throw new Error(`PostBlock does not own state ${State[unhandled]}`)
    }
    }
  }
}
