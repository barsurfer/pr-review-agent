import { config } from '../../config.js'
import { DeadlineAbortError, isSystemMessageRejection, sumAttempts, type LLMUsage, type LLMOptions } from '../../llm/shared.js'
import type { SharedPrefix } from '../client.js'
import { defaultTokenEstimator } from '../token-estimator.js'
import { recordPassCall } from '../bundled.js'
import type { ReviewContext, StageUsage } from '../types.js'

// Benchmark-only: outside it OpenRouter extra passes are non-streaming with an unretried 600 s timeout, so a large cap could hang a review.
export const extraPassMaxTokens = (ctx: ReviewContext): number => (ctx.outcomeSink && config.anthropic.extraPassMaxTokens) || config.anthropic.maxTokens

// An aborted stream's output count is a start-of-message snapshot, so only its input tokens count as spend; pass_calls shows null for the same reason.
export function spentUsage<U extends { output_tokens: number; reasoning_tokens?: number }>(err: unknown, usage: U | undefined): U | undefined {
  const partial = usage && err instanceof DeadlineAbortError ? { ...usage, output_tokens: 0, reasoning_tokens: undefined } : usage
  const completed = err instanceof DeadlineAbortError ? err.completed : undefined
  return completed ? (partial ? sumAttempts(completed, partial as unknown as LLMUsage) as unknown as U : completed as unknown as U) : partial
}

export const passStopAtSeconds = (): number => config.breadth.benchmarkDeadlineSeconds - config.breadth.judgeReserveSeconds

// Integer ms so limit_ms in the record is exact; undefined when no pass deadline applies (setting off, or not a benchmark run).
export function passTimeLeftMs(ctx: ReviewContext): number | undefined {
  if (!config.breadth.passDeadline || !ctx.outcomeSink) return undefined
  return Math.floor(passStopAtSeconds() * 1000 - (Date.now() - ctx.startTime))
}

// A plain cleared timer rather than AbortSignal.timeout, so no timer outlives the call and fake timers can drive it.
export async function withPassDeadline<T>(limitMs: number | undefined, call: (signal?: AbortSignal) => Promise<T>): Promise<T> {
  if (limitMs === undefined) return call()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), limitMs)
  try {
    return await call(controller.signal)
  } finally {
    clearTimeout(timer)
  }
}

export const stageUsage = (u: LLMUsage): StageUsage => ({
  input_tokens: u.input_tokens, output_tokens: u.output_tokens, cost_usd: u.cost_usd,
  cache_read_input_tokens: u.cache_read_input_tokens ?? 0, cache_creation_input_tokens: u.cache_creation_input_tokens ?? 0,
  ...(u.attempts ? { attempts: u.attempts } : {}),
})

export const sharedPrefix = (ctx: ReviewContext, stage: string): SharedPrefix | undefined =>
  ctx.cachePrefix && ctx.promptCache?.shared_stages.includes(stage) ? ctx.cachePrefix : undefined

const briefMessage = (err: unknown): string => String((err as Error).message ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)

type PassEffortExtra = Pick<LLMOptions, 'effortAfter' | 'keepEffort'>

export const hasCallUsage = (x: unknown): boolean => typeof x === 'object' && x !== null && 'callUsage' in x

// The row shows the last request only; an undefined callUsage that exists means it reported none.
export const callUsageOf = (x: { usage?: LLMUsage }): LLMUsage | undefined => (hasCallUsage(x) ? (x as { callUsage?: LLMUsage }).callUsage : x.usage)

// The effort a cached pass's row reports: what its last request sent, so the row stays honest after a fallback.
export function passEffortSent(ctx: ReviewContext, prefix: SharedPrefix | undefined): string | undefined {
  const pe = ctx.promptCache?.pass_effort
  if (!config.review.cachedPassEffort || !pe || !prefix) return undefined
  return pe.status === 'on' ? pe.effort : pe.status.startsWith('rejected_400') ? config.review.effort || 'default' : undefined
}

// Totals take the aggregate in usage and the row takes callUsage, so a paid attempt is counted once.
async function carryPrior<T extends { usage: LLMUsage }>(prior: LLMUsage | undefined, run: () => Promise<T>): Promise<T & { callUsage?: LLMUsage }> {
  if (!prior) return run()
  try {
    const result = await run()
    return { ...result, usage: sumAttempts(prior, result.usage), callUsage: result.usage }
  } catch (err: unknown) {
    if (typeof err !== 'object' || err === null) throw err
    const own = (err as { usage?: LLMUsage }).usage
    const spent = spentUsage(err, own)
    throw Object.assign(err, { usage: spent ? sumAttempts(prior, spent) : prior, callUsage: own })
  }
}

// The effort message rides after the cached block, so the cache still reads; a 400 turns it off for the run and the shipped request is sent instead.
export async function effortPass<T extends { usage: LLMUsage }>(ctx: ReviewContext, stage: string, limitMs: number | undefined, run: (extra?: PassEffortExtra) => Promise<T>): Promise<T & { callUsage?: LLMUsage }> {
  const pe = ctx.promptCache?.pass_effort
  const effort = config.review.cachedPassEffort
  if (!effort || !pe) return run()
  if (pe.status !== 'on') return pe.status.startsWith('rejected_400') ? run({ keepEffort: true }) : run()
  try {
    return await run({ effortAfter: effort, keepEffort: true })
  } catch (err: unknown) {
    if (!isSystemMessageRejection(err)) throw err
    recordPassCall(ctx, stage, extraPassMaxTokens(ctx), limitMs, (err as { usage?: LLMUsage }).usage, err, effort)
    pe.status = `rejected_400: ${briefMessage(err)}`
    console.warn(`  ${stage}: the per-message effort was rejected (${(err as Error).message}) — sending the shipped cached request; no later pass sends it`)
    return carryPrior((err as { usage?: LLMUsage }).usage, () => run({ keepEffort: true }))
  }
}

// The probes rejected the overlay-as-user-text layout, so a rejected system message falls back to today's uncached request, never to that.
export async function cachedOrUncached<T extends { usage: LLMUsage }>(ctx: ReviewContext, stage: string, limitMs: number | undefined, cached: () => Promise<T>, uncached: () => Promise<T>): Promise<T> {
  try {
    return await cached()
  } catch (err: unknown) {
    if (!isSystemMessageRejection(err)) throw err
    const withEffort = !!config.review.cachedPassEffort
    const failed = err as { usage?: LLMUsage }
    recordPassCall(ctx, stage, extraPassMaxTokens(ctx), limitMs, withEffort ? callUsageOf(failed) : undefined, err, withEffort ? passEffortSent(ctx, ctx.cachePrefix) : undefined)
    // The same model would reject every later pass too, so the rest of the run sends today's requests without another 400 each.
    const log = ctx.promptCache!
    const at = log.shared_stages.indexOf(stage)
    const message = briefMessage(err)
    log.uncached.push({ stage, reason: `rejected_400: ${message}` }, ...log.shared_stages.slice(at + 1).map(s => ({ stage: s, reason: 'off_after_400' as const })))
    log.shared_stages = log.shared_stages.slice(0, at)
    ctx.cachePrefix = undefined
    console.warn(`  ${stage}: the cached request was rejected (${(err as Error).message}) — re-sending it uncached; the prompt cache is off for the rest of this run`)
    return withEffort ? carryPrior(failed.usage, uncached) : uncached()
  }
}

// From the stored prefix, not estimatedInputTokens, which still counts file contexts a diff-only retry dropped.
export const cachedEstimate = (prefix: SharedPrefix, overlay: string, briefing: string): number =>
  defaultTokenEstimator.estimate(prefix.system.length + prefix.block.length + overlay.length + briefing.length)
