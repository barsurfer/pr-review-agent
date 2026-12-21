// ---------------------------------------------------------------------------
// Comment & footer formatting — string builders, no I/O
// ---------------------------------------------------------------------------

import { findingRenderer } from '../render/finding-renderer.js'
import type { Markup } from '../render/markup.js'

/** Build the footer appended to review comments. When a CI job URL is available, the
 *  "Review #N" label links to the build that posted the comment (Bitbucket renders HTML
 *  comments as visible text, so a markdown link is the clean way to carry the job link). */
export function buildReviewFooter(
  identity: string,
  model: string,
  promptSource: string,
  reviewNumber: number,
  commitShort: string,
  buildCommit: string,
  jobUrl?: string
): string {
  const review = jobUrl ? `[Review #${reviewNumber}](${jobUrl})` : `Review #${reviewNumber}`
  return `\n\n---\n*Reviewed by ${identity} (${model}) | Prompt: ${promptSource} | ${review} | Commit: ${commitShort} | Build: ${buildCommit}*`
}

/** Build the footer appended to reply comments. Links "Reply by …" to the CI job when available. */
export function buildReplyFooter(identity: string, model: string, jobUrl?: string): string {
  const label = `Reply by ${identity} (${model})`
  return jobUrl ? `\n\n---\n*[${label}](${jobUrl})*` : `\n\n---\n*${label}*`
}

/** Remove a previous review footer so it isn't duplicated on re-reviews. */
export function stripPreviousFooter(text: string): string {
  return text.replace(/\n---\n\*Reviewed by .*?\*\s*/g, '').trimEnd()
}

/** Strip internal DELTA_STATS HTML comment before posting. */
export function stripDeltaStats(text: string): string {
  return text.replace(/\n*<!--\s*DELTA_STATS:.*?-->\s*/g, '').trimEnd()
}

/** Strip the judge's validation notes — its sanctioned outlet for drop rationale,
 *  never meant to reach the PR. */
export function stripJudgeNotes(text: string): string {
  return text.replace(/\n*<!--\s*JUDGE_NOTES:[\s\S]*?-->\s*/g, '').trimEnd()
}

/** Strip any Jenkins metadata comment the model may have echoed from a prior review —
 *  the current run appends its own. */
export function stripJenkinsMeta(text: string): string {
  return text.replace(/\n*<!--\s*jenkins:[\s\S]*?-->\s*/gi, '').trimEnd()
}

/** Check whether Claude returned the NO_CHANGE stop word — exact, or as a standalone
 *  line when the model prepends a summary despite the prompt instruction. */
export function isNoChange(text: string): boolean {
  return /^[ \t]*NO_CHANGE[ \t]*$/m.test(text)
}

// Bitbucket renders a list right after a sentence as running text, so a blank line must precede it.
export function spaceLists(text: string): string {
  const out: string[] = []
  let fence = ''
  let inList = false
  for (const line of text.split('\n')) {
    const f = /^\s*(`{3,}|~{3,})/.exec(line)
    if (f && (!fence || f[1][0] === fence[0])) fence = fence ? '' : f[1][0]
    else if (!fence) {
      const item = /^\s*([-*+]|\d+[.)])\s/.test(line)
      if (item && !inList && out.length > 0 && out[out.length - 1].trim() !== '') out.push('')
      inList = item || (inList && /^\s+\S/.test(line))
    }
    out.push(line)
  }
  return out.join('\n')
}

/** Drop leaked model reasoning before the first "Summary" heading — reviewer and judge
 *  are both instructed to start there, but models sometimes think out loud first. */
export function stripPreamble(text: string): string {
  const match = text.match(/^#{1,4}[ \t]*Summary\b/im)
  if (!match || !match.index) return text
  return text.slice(match.index)
}

// Source string, not a RegExp: a shared g/y regex keeps lastIndex between calls and alternates results.
export const REVIEW_FOOTER_SOURCE = String.raw`^\*Reviewed by .+ \(.+\) \| Prompt: .+ \| (?:Review #\d+|\[Review #\d+\]\([^)]+\)) \| Commit: ([0-9a-f]+)( \| Build: [\w.-]+)?\*$`

/** Commit hash from the LAST review-footer line: finding text above it may also contain "Commit: <hex>". */
export function extractCommitHash(body: string): string | null {
  const matches = [...body.matchAll(new RegExp(REVIEW_FOOTER_SOURCE, 'gm'))]
  return matches.length ? matches[matches.length - 1][1] : null
}

// Pre-anchoring reading, kept only to detect where it disagrees with the footer reading on real PRs.
export function legacyCommitHash(body: string): string | null {
  const match = body.match(/Commit: ([a-f0-9]+)/)
  return match ? match[1] : null
}

/** Detect the agent's exact review footer line — a casual "Reviewed by" mention
 *  in a human comment must not match. The Build segment is optional so footers
 *  posted before it existed keep matching (dedup must survive the format change). */
export function hasReviewFooter(body: string): boolean {
  return /^\*Reviewed by .+ \(.+\) \| Prompt: .+ \| (?:Review #\d+|\[Review #\d+\]\([^)]+\)) \| Commit: [0-9a-f]+( \| Build: [\w.-]+)?\*$/m.test(body)
}

export const REPLY_FOOTER_SOURCE = String.raw`^\*(?:Reply by .+ \(.+\)|\[Reply by .+ \(.+\)\]\([^)]+\))\*$`

/** Detect the agent's exact reply footer line (plain or CI-linked). */
export function hasReplyFooter(body: string): boolean {
  return /^\*(?:Reply by .+ \(.+\)|\[Reply by .+ \(.+\)\]\([^)]+\))\*$/m.test(body)
}

// ---------------------------------------------------------------------------
// Structured reviewer output → posted markdown
// ---------------------------------------------------------------------------

// Bounded, model-assigned classification — analytics only; nothing keys off it and the judge never reassigns it.
export const ISSUE_TYPES = [
  'correctness', 'security', 'performance', 'reliability', 'data', 'api-contract', 'maintainability', 'tests', 'other',
] as const
export type IssueType = typeof ISSUE_TYPES[number]

// A missing or off-enum value (a provider that doesn't enforce the schema) collapses to `other`.
export const normalizeIssueType = (t: string | undefined): IssueType =>
  (ISSUE_TYPES as readonly string[]).includes(String(t)) ? (t as IssueType) : 'other'

export const SCENARIOS = ['install', 'feature_off', 'repeat', 'old_data', 'order', 'contract'] as const
export type Scenario = typeof SCENARIOS[number]

export interface AlsoAffected { file: string; lines: string; where: string }

export interface ReviewFinding {
  severity: 'LOW' | 'MEDIUM' | 'HIGH'
  title: string
  file?: string
  lines?: string
  body: string
  type?: IssueType
  also_affects?: AlsoAffected[]
  scenario?: Scenario
}

export interface ReviewObject {
  summary: string
  findings: ReviewFinding[]
  behavioral_diff: string[]
  production_risk: string[]
  unresolved_questions: string[]
  can_be_split?: string[]
  delta_stats?: { resolved: number; still_open: number; new_findings: number }
  no_change?: boolean
}

/** Judge's per-finding validation confidence — logged to results.jsonl, never posted. */
export interface FindingScore {
  title: string
  severity: 'LOW' | 'MEDIUM' | 'HIGH'
  score: number   // 0–10: judge's confidence the kept finding is real and correctly severed
  // Anchor transcribed from the finding's (file:line), so a consumer can locate it without re-parsing prose.
  file?: string
  lines?: string
}

const bullets = (items: string[]): string => items.map(i => `- ${i}`).join('\n')
// Empty list section → "None." rather than a bare heading (the model may return an empty array).
const listOrNone = (items: string[]): string => (items.length ? bullets(items) : 'None.')

export type RenderedFinding = Pick<ReviewFinding, 'severity' | 'title' | 'file' | 'lines' | 'body'>

// ids are keyed by the original finding index; without them the list layout stays, with the dialect when one is given.
export interface PostedOpts { ids?: readonly string[]; markup: Markup }

export function renderFinding(f: RenderedFinding, tag = '', suffix = '', markup?: Markup): string {
  return `${findingRenderer.render({ severity: f.severity, title: f.title, file: f.file, lines: f.lines, body: f.body, tag }, { kind: 'list', ...(markup ? { markup } : {}) })}${suffix}`
}

export function renderPostedFinding(f: RenderedFinding, id: string | undefined, posted: PostedOpts | undefined, tag = '', suffix = ''): string {
  if (!id || !posted) return renderFinding(f, tag, suffix, posted?.markup)
  return `${findingRenderer.render({ id, severity: f.severity, title: f.title, file: f.file, lines: f.lines, body: f.body }, { kind: 'block', markup: posted.markup })}${suffix}`
}

/** Render the reviewer's structured output into the posted markdown. The reviewer emits typed
 *  fields, not prose, so preamble/tone/footer can't leak in — this owns the shape the judge,
 *  dedup, and metrics parse. Merge Confidence is added downstream by the judge, not here. */
export function renderReview(r: ReviewObject, opts: { emptyFindings?: string; tag?: (index: number) => string; suffix?: (index: number) => string; order?: readonly number[]; posted?: PostedOpts } = {}): string {
  if (r.no_change) return 'NO_CHANGE'

  // tag and suffix stay keyed by the original index, so a reordered finding keeps its own block.
  const findings = r.findings.length
    ? (opts.order ?? r.findings.map((_, i) => i)).map(i => renderPostedFinding(r.findings[i], opts.posted?.ids?.[i], opts.posted, opts.tag?.(i) ?? '', opts.suffix?.(i) ?? '')).join('\n\n')
    : opts.emptyFindings ?? 'No findings.'

  const parts = [
    `### Summary\n${r.summary}`,
    `### Findings\n${findings}`,
    `### Behavioral Diff\n${listOrNone(r.behavioral_diff)}`,
    `### Production Risk\n${listOrNone(r.production_risk)}`,
    `### Unresolved Questions\n${listOrNone(r.unresolved_questions)}`,
  ]
  if (r.can_be_split?.length) parts.push(`### Can Be Split\n${bullets(r.can_be_split)}`)

  // delta_stats stays on the object as metrics-only metadata — not rendered into the posted
  // review. (Pre-structured-output it rode along as a stripped-before-posting HTML comment.)
  return parts.join('\n\n')
}

/** Tally findings by severity from the reviewer's structured output — the typed source for
 *  review metrics and the judge-run decision, replacing regex over the rendered markdown. */
export function countFindings(r: ReviewObject): { high: number; medium: number; low: number } {
  const tally = { high: 0, medium: 0, low: 0 }
  for (const f of r.findings) {
    if (f.severity === 'HIGH') tally.high++
    else if (f.severity === 'MEDIUM') tally.medium++
    else tally.low++
  }
  return tally
}

// Did a prior posted review (markdown only, no object) flag anything? Findings render as "- **SEVERITY – title**".
export function markdownHasFindings(body: string): boolean {
  return /^[ \t]*-\s*\*\*(HIGH|MEDIUM|LOW)\b/im.test(body)
}
