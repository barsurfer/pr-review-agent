import { config } from '../config.js'
import { describeHttpError } from '../vcs/http-retry.js'
import { buildUsageRecord, logUsageRecord } from './usage.js'
import type { UsageRecord } from './usage.js'
import { tokenSummaryLine } from './token-metrics.js'
import { addUsage } from './bundled.js'
import { State } from './types.js'
import type { ReviewContext, OutcomeSink, TriggerInfo } from './types.js'
import type { VCSAdapter } from '../vcs/adapter.js'
import { selectInlineEngine } from '../inline/engine.js'
import { transition } from './fsm/registry.js'
import { markHeadChecked } from './fsm/shared.js'
import { narrowTargetMergeDelta } from './fsm/history.js'

export type { UsageRecord } from './usage.js'
export { noReplySkipReason } from './fsm/replies.js'
export { narrowTargetMergeDelta } from './fsm/history.js'
export { headIsMergeOnReviewed } from './fsm/judge.js'

export async function review(adapter: VCSAdapter, prId: string, dryRun = false, promptPath?: string, force: 'off' | 'clean' | 're-review' = 'off', logUsage = false, repoSlug = '', outcomeSink?: OutcomeSink, trigger?: TriggerInfo, checkedCommit?: string): Promise<UsageRecord | null> {
  console.log(`\nStarting review for PR #${prId}`)

  const startTime = Date.now()
  const ctx: ReviewContext = {
    adapter, prId, dryRun, promptPath, force, logUsage, repoSlug, outcomeSink, trigger, checkedCommit, startTime,
    inline: selectInlineEngine(adapter, outcomeSink),
    usage: { input_tokens: 0, output_tokens: 0, cache_read: 0, cache_write: 0 },
    remainderRequests: [],
    estimatedInputTokens: 0,
    action: 'ERROR',
    reviewNumber: 0,
  }

  let error: { type: string; message: string; status: number | null } | null = null

  try {
    let state = State.CHECK_TRIGGER
    while (state !== State.DONE) {
      state = ctx.inline ? await ctx.inline.step(state, ctx, { transition, markHeadChecked, narrowTargetMergeDelta }) : await transition(state, ctx)
    }
  } catch (err: unknown) {
    ctx.action = 'ERROR'
    const e = err as Error & { status?: number; usage?: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number; cost_usd?: number; reasoning_tokens?: number } }
    // A truncated response carries its usage — fold it in so the record shows the real token spend
    // (often large: that is why it truncated) instead of zeros.
    if (e.usage) {
      addUsage(ctx, e.usage)
      ;(ctx.remainderRequests ??= []).push({ usage: e.usage, model: ctx.failedModel ?? config.anthropic.model })
    }
    const where = describeHttpError(err)
    error = {
      type: e.constructor.name,
      message: where ? `${e.message} [${where}]` : e.message,
      status: e.status ?? null,
    }
  }

  const record = buildUsageRecord(ctx, Date.now() - startTime, error)
  console.log(`\n=== Usage ===\n${JSON.stringify(record, null, 2)}`)
  const tokenLine = tokenSummaryLine(record)
  if (tokenLine) console.log(tokenLine)

  if (logUsage) {
    logUsageRecord(record)
  }

  if (error) throw new Error(error.message)

  return record
}
