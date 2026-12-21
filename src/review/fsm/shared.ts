import { config } from '../../config.js'
import type { LoadedPrompt } from '../../prompt/loader.js'
import { finalizeContextSections } from '../lens-sections.js'
import type { SectionBlock } from '../section-render.js'
import { legacyCommitHash } from '../formatter.js'
import { inlineActive } from '../bundled.js'
import type { ReviewContext } from '../types.js'

// The CLI maps an empty --force to 'off', but review() is also called directly, so '' or an unknown mode must not count as forced.
export const forced = (ctx: ReviewContext): boolean => ctx.force === 'clean' || ctx.force === 're-review'

// `source` itself stays unsuffixed because records and dashboards group on it.
export const promptLabel = (p: LoadedPrompt): string => (p.lookupFailed ? `${p.source} (lookup failed)` : p.source)

// CI stores checked_commit from this, so only points where the head's reviewable content was really checked may set it.
export function markHeadChecked(ctx: ReviewContext): void {
  if (forced(ctx) || ctx.dryRun || ctx.outcomeSink || ctx.bundleUncertain || ctx.deltaFetchFailed) return
  ctx.headChecked = true
}

// A rejection can be any value, even a prototype-less object, so describing it must never throw out of a fail-open path.
export function errorText(err: unknown): string {
  try { return String((err as Error | undefined)?.message ?? err) } catch { return 'unknown error' }
}

// Temporary signal: shows whether the footer-anchored hash ever differs from the old first-match reading on real PRs.
export function warnOnHashDisagreement(prId: string, body: string, footerHash: string | null): void {
  const legacy = legacyCommitHash(body)
  if (legacy !== footerHash) console.warn(`  Footer commit ${footerHash} differs from legacy first match ${legacy} (PR ${prId})`)
}

// Also-affects rows exist only in findings.json, so production never asks for the field.
export const hiBench = (ctx: ReviewContext): boolean => !!config.review.highImpact && !!ctx.outcomeSink

// Site rows exist only in findings.json, so production never asks for the field.
export const fpSites = (ctx: ReviewContext): boolean => !!config.review.firstPassSites && !!ctx.outcomeSink

export const finalizeRunSections = (ctx: ReviewContext, posted: boolean): SectionBlock[] => finalizeContextSections(ctx, inlineActive(ctx) ? ctx.inline?.openAnchors ?? [] : [], posted)
