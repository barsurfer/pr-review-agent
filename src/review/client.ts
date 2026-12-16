import { readFileSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { createHash } from 'crypto'
import { createProvider, type LLMUsage, type UserPart } from '../llm/provider.js'
import { sumAttempts, ContentFilterError } from '../llm/shared.js'
import { renderReview, ISSUE_TYPES, SCENARIOS, type ReviewObject, type ReviewFinding, type FindingScore } from './formatter.js'
import type { KeptFinding, FirstPassSite } from './findings-output.js'
import {
  REASON_CATEGORIES, DEFAULT_JUDGE_POLICY, sanitizeCodeProposal, applyJudgeDecisions, renderCandidatesForJudge, summarizeDecisions,
  type JudgeOutput, type JudgePolicy, type JudgeOptions, type AppliedDecision, type JudgeAnomalies, type RenderJudged,
} from './judge-decisions.js'
import { composeJudgePrompt, PROPOSAL_CODE, QUALITY_DECISION_PROPERTIES, PROPOSAL_DECISION_PROPERTIES, PROPOSAL_CODE_DECISION_PROPERTIES, SHOWN_ANCHOR_DESCRIPTIONS } from './judge-quality.js'
import { stripOwnSuggestedFixes } from './suggested-fix.js'
import { stripOwnSections } from './section-render.js'
import { numberDiffLines, numberFileLines } from './parsers.js'
import { recommendableLenses, sanitizeLensRecommendations, type LensRecommendation } from './lenses.js'
import type { PRInfo, ReviewComment, CommentReply } from '../vcs/adapter.js'
import type { FileContext } from '../context/fetcher.js'
import type { LoadedPrompt } from '../prompt/loader.js'

const REPLY_MAX_TOKENS = 4096

export interface ModelResult {
  text: string
  usage: LLMUsage
  /** Reviewer's structured output — typed source for findings/delta metrics. Review runs only. */
  review?: ReviewObject
  lensRecommendations?: LensRecommendation[] | null
  cacheBlock?: string
  priorStatus?: PriorStatusItem[]
}

export interface PriorStatusItem { id: string; status: 'fixed' | 'still_open'; evidence: string; evidence_file?: string }
export interface FixConfirmation { id: string; verdict: 'confirmed' | 'not_fixed' | 'unsure'; evidence: string }
export interface ConfirmInput { block: string; ids: readonly string[]; crossFile?: boolean }

// The prefix every cached call repeats byte for byte: the reviewer's system prompt, its schema and its user message.
export interface SharedPrefix {
  system: string
  schema: Record<string, unknown>
  block: string
  sessionId?: string
}

export interface JudgeSanity { retried: boolean; degenerate_after_retry: boolean; reasons: string[] }

export interface JudgeResult extends ModelResult {
  /** Validation reasoning — logged, never posted. */
  notes?: string
  /** Per-finding 0–10 confidence for the kept findings — logged to results.jsonl, never posted. */
  scores?: FindingScore[]
  /** sha256-12 of the judge system prompt actually used — config attribution for usage records. */
  promptHash?: string
  decisions?: AppliedDecision[]
  anomalies?: JudgeAnomalies
  kept?: KeptFinding[]
  render?: RenderJudged
  renderWith?: RenderJudged
  proposalsDropped?: number
  sanity?: JudgeSanity
  retryRefusal?: ContentFilterError
  confirmations?: FixConfirmation[]
}

// The judge rules on candidate ids and the app renders the comment, so reasoning can't leak; the judge only anchors candidates whose reviewer location has no numeric line.
export const JUDGE_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    decisions: {
      type: 'array',
      description: 'Exactly one decision per candidate id in the review. Internal — logged, never posted.',
      items: {
        type: 'object',
        properties: {
          candidate_id: { type: 'string', description: 'The candidate id from the review, e.g. "c0".' },
          reason_category: { type: 'string', enum: [...REASON_CATEGORIES], description: 'The single category that best explains the decision.' },
          evidence: { type: 'string', description: 'file:line and a short quote of the code that settles it. For incorrect and already_handled, the code that contradicts or covers the claim. Empty string when there is none.' },
          note: { type: 'string', description: 'One sentence: why this category.' },
          score: { type: 'integer', description: '0–10 confidence the candidate is a real problem at its stated severity: 10 = certain with quoted evidence; 5 = plausible but not fully verifiable; 0 = speculative. Independent of severity.' },
          rewritten_body: { type: 'string', description: 'Only for a candidate you keep whose body is verbose or unclear: problem, why it matters, fix, in 1–3 sentences. Omit to keep the reviewer text.' },
          question: { type: 'string', description: 'framework_uncertainty only: the open question, one line, as it should appear under Unresolved Questions.' },
          anchor_file: { type: 'string', description: 'Only when the candidate shows no numeric line: the file path where the problem is in the diff.' },
          anchor_lines: { type: 'string', description: 'Only when the candidate shows no numeric line: digits only — the line number or range, e.g. "42" or "26-31", never a symbol name or quoted code.' },
          anchor_quote: { type: 'string', description: 'For a candidate you keep: a verbatim copy of the single diff line that best locates it — exactly as it appears, one line only, not a line number, not a paraphrase, not multiple lines joined. Lets the system anchor it from the diff when the line number is unknown.' },
        },
        required: ['candidate_id', 'reason_category', 'evidence', 'note', 'score'],
        additionalProperties: false,
      },
    },
    summary: { type: 'string', description: 'One-line production risk assessment of the PR itself — what changed and whether it is safe.' },
    behavioral_diff: { type: 'array', items: { type: 'string' }, description: 'What changed and why it matters, one short line each.' },
    production_risk: { type: 'array', items: { type: 'string' }, description: 'Failure scenarios tied to kept findings only.' },
    unresolved_questions: { type: 'array', items: { type: 'string' }, description: 'Questions still open after validation, excluding framework_uncertainty candidates.' },
    merge_confidence: { type: 'integer', description: '0–100: overall confidence the PR is safe to merge.' },
  },
  required: ['decisions', 'summary', 'behavioral_diff', 'production_risk', 'unresolved_questions', 'merge_confidence'],
  additionalProperties: false,
} as const

const schemaVariants = new Map<string, Record<string, unknown>>()

// Flag-off returns the shared constant itself, so the model-facing schema (and any identity check on it) is unchanged.
export function judgeOutputSchema(quality: boolean, shownAnchors: boolean, proposals = false, code = false): Record<string, unknown> {
  if (!quality && !shownAnchors && !proposals) return JUDGE_OUTPUT_SCHEMA
  const codeProposals = proposals && code
  const key = `${quality}:${shownAnchors}:${proposals}${codeProposals ? ':code' : ''}`
  const cached = schemaVariants.get(key)
  if (cached) return cached
  const schema = structuredClone(JUDGE_OUTPUT_SCHEMA) as unknown as { properties: { decisions: { items: { properties: Record<string, unknown> } } } }
  const props = schema.properties.decisions.items.properties as Record<string, { description?: string }>
  if (shownAnchors) {
    props.anchor_file.description = SHOWN_ANCHOR_DESCRIPTIONS.anchor_file
    props.anchor_lines.description = SHOWN_ANCHOR_DESCRIPTIONS.anchor_lines
  }
  if (quality) Object.assign(props, structuredClone(QUALITY_DECISION_PROPERTIES))
  if (proposals) Object.assign(props, structuredClone(codeProposals ? PROPOSAL_CODE_DECISION_PROPERTIES : PROPOSAL_DECISION_PROPERTIES))
  schemaVariants.set(key, schema)
  return schema
}

// The reviewer emits typed fields, not prose — the system renders the markdown (renderReview),
// so preamble, tone, or a footer can't leak into the posted review. Mirrors base-prompt.txt's
// OUTPUT section; the judge adds Merge Confidence downstream.
export const REVIEW_OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string', description: 'One-line production risk assessment. On a re-review, note which previous findings are fixed vs still open.' },
    findings: {
      type: 'array',
      description: 'Issues being flagged, most severe first. New findings only on a re-review — previous findings are already on record.',
      items: {
        type: 'object',
        properties: {
          severity: { type: 'string', enum: ['LOW', 'MEDIUM', 'HIGH'], description: 'HIGH only for a confirmed, reproducible runtime failure (crash, data loss, security breach, outage).' },
          title: { type: 'string', description: 'Short label for the issue.' },
          file: { type: 'string', description: 'File path when the finding is tied to specific code. Omit if not line-specific.' },
          lines: { type: 'string', description: 'The diff line number or range as digits only, e.g. "42" or "26-31". NEVER a function/symbol name or quoted code. Omit only for a genuinely file-level finding.' },
          body: { type: 'string', description: 'Problem, why it matters, fix. Terse — no essays.' },
          type: { type: 'string', enum: [...ISSUE_TYPES], description: 'The one dominant issue category. performance = slow/expensive under normal operation; reliability = hangs/leaks/fails under error, timeout, or retry. Omit if none clearly applies.' },
        },
        required: ['severity', 'title', 'body'],
        additionalProperties: false,
      },
    },
    behavioral_diff: { type: 'array', items: { type: 'string' }, description: 'What changed vs the target branch and why it matters, as short bullets.' },
    production_risk: { type: 'array', items: { type: 'string' }, description: 'Concrete failure modes and realistic outage scenarios, as short bullets.' },
    unresolved_questions: { type: 'array', items: { type: 'string' }, description: 'Anything you cannot verify as safe. Empty only when genuinely nothing is open. New questions only on a re-review.' },
    can_be_split: { type: 'array', items: { type: 'string' }, description: 'Only when a SPLIT CHECK instruction is present: independent themes this PR could split into. Empty/omitted if cohesive.' },
    delta_stats: {
      type: 'object',
      description: 'Only on a re-review: counts vs the previous review.',
      properties: {
        resolved: { type: 'integer', description: 'Previous findings fixed by the new commits.' },
        still_open: { type: 'integer', description: 'Previous findings still present.' },
        new_findings: { type: 'integer', description: 'New findings introduced in this re-review.' },
      },
      required: ['resolved', 'still_open', 'new_findings'],
      additionalProperties: false,
    },
    no_change: { type: 'boolean', description: 'Set true ONLY on a re-review (when a previous review is in context) and nothing material changed — no findings resolved, none new, only cosmetic edits. NEVER set it on a first review. Leave the other fields empty when true.' },
  },
  required: ['summary', 'findings', 'behavioral_diff', 'production_risk', 'unresolved_questions'],
  additionalProperties: false,
} as const

// Appended to the reviewer prompt only on a compact re-review that lists open findings, never to the stored prompt.
export const PRIOR_STATUS_ADDON = `

## PRIOR FINDING STATUS
The message lists open findings from earlier reviews (ids F1, F2, ...). Give each one an entry in prior_status.
- "fixed" only when Changes Since Your Last Review changes the finding's own lines, or lines within 3 lines of them, so the problem described can no longer happen. In evidence, copy exactly one added or removed line from Changes Since Your Last Review that shows the fix.
- Otherwise "still_open" with empty evidence. A moved or reformatted line, a change elsewhere in the file, or a comment saying it is fixed is not a fix.
Do not report a finding you mark fixed again in findings.`

export const PRIOR_STATUS_ADDON_CROSS_FILE = `

## PRIOR FINDING STATUS
The message lists open findings from earlier reviews (ids F1, F2, ...). Give each one an entry in prior_status.
- "fixed" when Changes Since Your Last Review changes the finding's own lines, or lines within 3 lines of them, so the problem described can no longer happen. In evidence, copy exactly one added or removed line from Changes Since Your Last Review that shows the fix, and leave evidence_file empty.
- Also "fixed" when the fix is in another file: Changes Since Your Last Review changes code in another file that every path described in the finding runs through (for example a caller, a shared helper, an interceptor or a guard), so the problem can no longer happen on any of those paths. In evidence, copy exactly one added or removed line of that file that shows the fix, and set evidence_file to that file's path exactly as shown in Changes Since Your Last Review.
- Otherwise "still_open" with empty evidence and empty evidence_file. These are not a fix: a moved or reformatted line; a change elsewhere in the finding's own file that its path does not run through; a change in another file that leaves any path described in the finding open; a new helper that the finding's code does not call yet; a comment saying it is fixed.
Do not report a finding you mark fixed again in findings.`

export const priorStatusAddon = (crossFile: boolean): string => (crossFile ? PRIOR_STATUS_ADDON_CROSS_FILE : PRIOR_STATUS_ADDON)

let lensRecommendationSchema: Record<string, unknown> | undefined

// Cloned per call: the finding id enum differs between calls, and REVIEW_OUTPUT_SCHEMA's findings subtree is shared with the breadth schema.
function withPriorStatus(base: Record<string, unknown>, priorIds: readonly string[], crossFile = false): Record<string, unknown> {
  const schema = structuredClone(base) as { properties: Record<string, unknown>; required: string[] }
  schema.properties.prior_status = {
    type: 'array',
    description: 'One entry per open finding from an earlier review that the message lists.',
    items: {
      type: 'object',
      properties: {
        id: { type: 'string', enum: [...priorIds] },
        status: { type: 'string', enum: ['fixed', 'still_open'] },
        evidence: { type: 'string', description: 'For fixed: one added or removed line copied exactly from Changes Since Your Last Review. Empty for still_open.' },
        ...(crossFile ? { evidence_file: { type: 'string', description: "For fixed with the fix in another file: the path of the file the evidence line comes from, exactly as shown in Changes Since Your Last Review. Empty when the evidence is in the finding's own file, and for still_open." } } : {}),
      },
      required: crossFile ? ['id', 'status', 'evidence', 'evidence_file'] : ['id', 'status', 'evidence'],
      additionalProperties: false,
    },
  }
  schema.required.push('prior_status')
  return schema
}

// Log-only, so lens gating can be checked offline against golden hits before any lens is skipped on the reviewer's word.
export function reviewOutputSchema(lensRecommendation: boolean, priorIds?: readonly string[], crossFile = false): Record<string, unknown> {
  if (priorIds && priorIds.length > 0) return withPriorStatus(reviewOutputSchema(lensRecommendation), priorIds, crossFile)
  if (!lensRecommendation) return REVIEW_OUTPUT_SCHEMA
  if (lensRecommendationSchema) return lensRecommendationSchema
  const schema = structuredClone(REVIEW_OUTPUT_SCHEMA) as unknown as { properties: Record<string, unknown>; required: string[] }
  const triggers = recommendableLenses().map(l => `${l.name} (${l.when})`).join('; ')
  schema.properties.lens_recommendations = {
    type: 'array',
    description: `A focused follow-up review pass exists for each of these concerns: ${triggers}. List a lens only when THIS diff has substantive changed code for that concern in which a dedicated pass could plausibly find a real defect the change introduces. Return an empty array for small, cosmetic, or unrelated changes. This does not affect the review itself and is not shown to the developer.`,
    items: {
      type: 'object',
      properties: {
        lens: { type: 'string', enum: recommendableLenses().map(l => l.name) },
        reason: { type: 'string', description: 'One short clause naming the changed code that gives this concern real surface.' },
      },
      required: ['lens', 'reason'],
      additionalProperties: false,
    },
  }
  schema.required.push('lens_recommendations')
  lensRecommendationSchema = schema
  return schema
}

export async function runReview(
  apiKey: string,
  model: string,
  maxRetries: number,
  maxTokens: number,
  effort: string,
  prInfo: PRInfo,
  diff: string,
  fileContexts: FileContext[],
  prompt: LoadedPrompt,
  previousReviews: ReviewComment[],
  developerReplies: CommentReply[] = [],
  changesSinceLastReview = '',
  lineNumbers = false,
  lensRecommendation = false,
  cache?: { schema: Record<string, unknown>; sessionId?: string },
  prior?: { block: string },
  // Compact inline only: the open finding ids the reviewer must give a status.
  priorIds?: readonly string[],
  priorCrossFile = false,
): Promise<ModelResult> {
  const userMessage = buildUserMessage(prInfo, diff, fileContexts, previousReviews, developerReplies, changesSinceLastReview, lineNumbers, prior?.block)

  console.log(`Sending request to the model (${model}, maxRetries: ${maxRetries})...`)
  const callOpts = { model, maxTokens, maxRetries, effort: effort || undefined }
  // A log-only field must never cost a review, so a model that omits it still yields the review.
  const claims = !!priorIds && priorIds.length > 0
  const tolerated = [...(lensRecommendation ? ['lens_recommendations'] : []), ...(claims ? ['prior_status'] : [])]
  const opts = tolerated.length > 0 ? { ...callOpts, tolerateMissing: tolerated } : callOpts
  // A malformed optional pass extra in F must not cost the reviewer an OpenRouter resend; also_affects and scenario sit below the deep check.
  const sites = !!cache && 'first_pass_sites' in ((cache.schema as { properties?: object }).properties ?? {})
  const cacheOpts = sites ? { ...opts, tolerateMissing: [...(lensRecommendation ? ['lens_recommendations'] : []), 'first_pass_sites'] } : opts
  const { object: raw, usage } = cache
    ? await createProvider(apiKey).completeStructured<ReviewObject & { lens_recommendations?: unknown; first_pass_sites?: unknown; prior_status?: unknown }>(
        prompt.content, [{ text: userMessage, cache: true }], cache.schema, cache.sessionId ? { ...cacheOpts, sessionId: cache.sessionId } : cacheOpts,
      )
    : await createProvider(apiKey).completeStructured<ReviewObject & { lens_recommendations?: unknown; first_pass_sites?: unknown; prior_status?: unknown }>(
        prompt.content, userMessage, reviewOutputSchema(lensRecommendation, priorIds, priorCrossFile), opts,
      )
  // missingRequired passes a null key and strict:false (OpenRouter) can send one; null findings is no verdict, so fail as a missing key does, keeping the paid usage.
  if (!Array.isArray(raw.findings)) throw Object.assign(new Error('Structured output missing required field(s): findings'), { usage })
  const { lens_recommendations: recommended, prior_status: claimed, ...stripped } = raw
  const reviewed = cache ? stripPassExtras(stripped) : lensRecommendation || claims ? stripped : raw
  const object = coerceTextLists(reviewed)
  const text = renderReview(object)

  console.log(`Review received (${usage.input_tokens} in / ${usage.output_tokens} out tokens, ${object.no_change ? 'NO_CHANGE' : `${object.findings.length} findings`})`)

  const base: ModelResult = lensRecommendation
    ? { text, usage, review: object, lensRecommendations: sanitizeLensRecommendations(recommended) }
    : { text, usage, review: object }
  const result: ModelResult = claims ? { ...base, priorStatus: sanitizePriorStatus(claimed, priorIds, priorCrossFile) } : base
  return cache ? { ...result, cacheBlock: userMessage } : result
}

// Strict:false providers can send anything, so only well-formed entries for ids this call listed survive.
export function sanitizePriorStatus(raw: unknown, ids: readonly string[], crossFile = false): PriorStatusItem[] {
  if (!Array.isArray(raw)) return []
  const items = raw.filter((r): r is PriorStatusItem => !!r && typeof r === 'object' && typeof r.id === 'string' && ids.includes(r.id) && (r.status === 'fixed' || r.status === 'still_open'))
    .map(r => {
      const file = crossFile && typeof r.evidence_file === 'string' ? r.evidence_file.trim() : ''
      return { id: r.id, status: r.status, evidence: typeof r.evidence === 'string' ? r.evidence : '', ...(file ? { evidence_file: file } : {}) }
    })
  // Contradictory entries for one id cannot support a claim, so that id stays open.
  return [...new Set(items.map(i => i.id))].map(id => {
    const own = items.filter(i => i.id === id)
    return own.every(i => i.status === own[0].status) ? own[0] : { id, status: 'still_open' as const, evidence: '' }
  })
}

// The shared schema offers the passes' extras to the reviewer too; its own review must never carry them.
function stripPassExtras(review: ReviewObject & { first_pass_sites?: unknown }): ReviewObject {
  const { first_pass_sites: _sites, ...rest } = review
  return { ...rest, findings: rest.findings.map(f => {
    if (!f || typeof f !== 'object') return f
    const { also_affects: _also, scenario: _scenario, ...kept } = f
    return kept
  }) }
}

const REQUIRED_TEXT_LISTS = ['behavioral_diff', 'production_risk', 'unresolved_questions'] as const

// These lists only feed the rendered text, so a null one from a strict:false provider is safely empty.
function coerceTextLists(review: ReviewObject): ReviewObject {
  const coerced: string[] = REQUIRED_TEXT_LISTS.filter(k => !Array.isArray(review[k]))
  if (review.can_be_split !== undefined && !Array.isArray(review.can_be_split)) coerced.push('can_be_split')
  if (!coerced.length) return review
  console.warn(`  Reviewer returned ${coerced.join(', ')} as a non-list — treated as empty`)
  const fixed: Record<string, unknown> = { ...review }
  for (const k of coerced) fixed[k] = []
  return fixed as unknown as ReviewObject
}

// Findings only, with the reviewer's item schema so the two can't drift; a distinct object because tests dispatch their mocks on schema identity.
export const BREADTH_OUTPUT_SCHEMA = {
  type: 'object',
  properties: { findings: REVIEW_OUTPUT_SCHEMA.properties.findings },
  required: ['findings'],
  additionalProperties: false,
} as const

const ALSO_AFFECTS_PROPERTY = { type: 'array', description: 'Other changed files in this diff where this same defect also occurs and that you are not reporting as a finding of their own: the same root cause causing the same failure at a sibling call site, a parallel handler or route, or the other side of a mismatched contract. One entry per place, at most 3. Omit it when the defect is in one file. Never list this finding\'s own file, a place mentioned only as evidence, cause, contrast, documentation or where the fix goes, or a different problem.', items: { type: 'object', properties: { file: { type: 'string', description: 'Path of the other changed file, exactly as it appears in the diff.' }, lines: { type: 'string', description: 'Digits only: the added or changed line or range in that file where the same defect occurs, e.g. "46" or "60-62".' }, where: { type: 'string', description: 'A few words naming the code at that line, e.g. "handleCreate dispatches CREATE_WORKSPACE without a flush".' } }, required: ['file', 'lines', 'where'], additionalProperties: false } }

const FIRST_PASS_SITES_PROPERTY = { type: 'array', description: 'Other changed files where the defect of a first-pass finding also occurs; see OTHER SITES OF FIRST-PASS FINDINGS. Omit when there are none.', items: { type: 'object', properties: { id: { type: 'string', description: 'The bracketed id of a first-pass finding in the message, e.g. "c3".' }, ...ALSO_AFFECTS_PROPERTY.items.properties }, required: ['id', 'file', 'lines', 'where'], additionalProperties: false } }

const SCENARIO_PROPERTY = { type: 'string', enum: [...SCENARIOS], description: 'Only for a finding found by tracing a scenario or contract named in SECOND LOOK item 4 or the IMPACT LENS: which one. Omit otherwise.' }

const findingsVariants = new Map<string, Record<string, unknown>>()

// No option returns BREADTH_OUTPUT_SCHEMA itself (tests dispatch on its identity); a variant is a clone because REVIEW_OUTPUT_SCHEMA shares the findings subtree.
export function findingsOutputSchema(opts: { alsoAffects?: boolean; scenario?: boolean; firstPassSites?: boolean } = {}): Record<string, unknown> {
  const alsoAffects = !!opts.alsoAffects, scenario = !!opts.scenario, firstPassSites = !!opts.firstPassSites
  if (!alsoAffects && !scenario && !firstPassSites) return BREADTH_OUTPUT_SCHEMA
  const key = `${alsoAffects}:${scenario}${firstPassSites ? ':sites' : ''}`
  const cached = findingsVariants.get(key)
  if (cached) return cached
  const schema = structuredClone(BREADTH_OUTPUT_SCHEMA) as unknown as { properties: { findings: { items: { properties: Record<string, unknown> } } } & Record<string, unknown> }
  const props = schema.properties.findings.items.properties
  if (alsoAffects) props.also_affects = structuredClone(ALSO_AFFECTS_PROPERTY)
  if (scenario) props.scenario = structuredClone(SCENARIO_PROPERTY)
  if (firstPassSites) schema.properties.first_pass_sites = structuredClone(FIRST_PASS_SITES_PROPERTY)
  findingsVariants.set(key, schema)
  return schema
}

const ALSO_AFFECTS_KEEP = 10

// A strict:false provider (OpenRouter) can return any shape for these optional fields.
export function sanitizeFindingExtras(finding: ReviewFinding): ReviewFinding {
  if (!finding || typeof finding !== 'object') return finding
  const { also_affects: rawAlso, scenario: rawScenario, ...rest } = finding as Omit<ReviewFinding, 'also_affects' | 'scenario'> & { also_affects?: unknown; scenario?: unknown }
  const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
  const also = (Array.isArray(rawAlso) ? rawAlso : []).flatMap(e => {
    if (!e || typeof e !== 'object') return []
    const { file, lines, where } = e as Record<string, unknown>
    const entry = { file: text(file), lines: text(lines), where: text(where).replace(/\s+/g, ' ') }
    return entry.file && entry.lines && entry.where ? [entry] : []
  }).slice(0, ALSO_AFFECTS_KEEP)
  const scenario = SCENARIOS.find(s => s === rawScenario)
  return { ...rest, ...(also.length ? { also_affects: also } : {}), ...(scenario ? { scenario } : {}) }
}

const sharedVariants = new Map<string, Record<string, unknown>>()

// The reviewer also gets schema F but none of the pass sections the default descriptions cite, so F words them without those names.
const SHARED_SCENARIO_DESCRIPTION = 'Only when your instructions name scenarios or contracts to trace and this finding came from tracing one: which one. Omit otherwise.'
const SHARED_SITES_DESCRIPTION = 'Only when your instructions ask for other sites of first-pass findings: other changed files where such a finding\'s defect also occurs. Omit otherwise.'

// Schema F: the reviewer's schema plus every extra a pass in this run may fill; no extra returns the reviewer's schema object itself.
export function sharedOutputSchema(opts: { lensRecommendation?: boolean; alsoAffects?: boolean; scenario?: boolean; firstPassSites?: boolean }): Record<string, unknown> {
  const base = reviewOutputSchema(!!opts.lensRecommendation)
  const alsoAffects = !!opts.alsoAffects, scenario = !!opts.scenario, firstPassSites = !!opts.firstPassSites
  if (!alsoAffects && !scenario && !firstPassSites) return base
  const key = `${!!opts.lensRecommendation}:${alsoAffects}:${scenario}:${firstPassSites}`
  const cached = sharedVariants.get(key)
  if (cached) return cached
  const schema = structuredClone(base) as { properties: Record<string, unknown> & { findings: { items: { properties: Record<string, unknown> } } } }
  const props = schema.properties.findings.items.properties
  if (alsoAffects) props.also_affects = structuredClone(ALSO_AFFECTS_PROPERTY)
  if (scenario) props.scenario = { ...structuredClone(SCENARIO_PROPERTY), description: SHARED_SCENARIO_DESCRIPTION }
  if (firstPassSites) schema.properties.first_pass_sites = { ...structuredClone(FIRST_PASS_SITES_PROPERTY), description: SHARED_SITES_DESCRIPTION }
  sharedVariants.set(key, schema)
  return schema
}

// Schema F requires the reviewer's text fields too; a pass leaves them empty, so only findings and its item keys may trigger a resend.
export const SHARED_PASS_TOLERATE = ['summary', 'behavioral_diff', 'production_risk', 'unresolved_questions', 'can_be_split', 'lens_recommendations', 'first_pass_sites']

export type SiteDropReason = 'not_array' | 'not_object' | 'unknown_id' | 'bad_file' | 'bad_lines' | 'bad_where' | 'over_keep'

// Keyed by first-pass candidate index; an id the pass was not briefed with, or a malformed entry, is dropped rather than resent.
export function sanitizeFirstPassSites(raw: unknown, ids: ReadonlyMap<string, number>, via: FirstPassSite['via']): { sites: Map<number, FirstPassSite[]>; dropped: Partial<Record<SiteDropReason, number>> } {
  const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
  const sites = new Map<number, FirstPassSite[]>()
  const dropped: Partial<Record<SiteDropReason, number>> = {}
  const drop = (reason: SiteDropReason) => { dropped[reason] = (dropped[reason] ?? 0) + 1 }
  if (raw !== undefined && !Array.isArray(raw)) drop('not_array')
  for (const e of Array.isArray(raw) ? raw : []) {
    if (!e || typeof e !== 'object') { drop('not_object'); continue }
    const { id, file, lines, where } = e as Record<string, unknown>
    const key = text(id).replace(/^\[|\]$/g, '').toLowerCase()
    const index = ids.get(key)
    const site: FirstPassSite = { id: key, file: text(file), lines: text(lines), where: text(where).replace(/\s+/g, ' '), via }
    if (index === undefined) { drop('unknown_id'); continue }
    if (!site.file) { drop('bad_file'); continue }
    if (!site.lines) { drop('bad_lines'); continue }
    if (!site.where) { drop('bad_where'); continue }
    const list = sites.get(index) ?? []
    if (list.length >= ALSO_AFFECTS_KEEP) { drop('over_keep'); continue }
    sites.set(index, [...list, site])
  }
  return { sites, dropped }
}

export async function runLens(
  apiKey: string,
  model: string,
  maxRetries: number,
  maxTokens: number,
  effort: string,
  prInfo: PRInfo,
  diff: string,
  fileContexts: FileContext[],
  systemPrompt: string,
  briefing: string,
  lineNumbers = false,
  label = 'lens',
  schema: Record<string, unknown> = BREADTH_OUTPUT_SCHEMA,
  signal?: AbortSignal,
  // Re-reviews only: the same history the reviewer saw, so a first-review request stays byte-identical.
  history?: { previousReviews: ReviewComment[]; developerReplies: CommentReply[]; changesSinceLastReview: string; priorBlock?: string },
): Promise<{ findings: ReviewFinding[]; usage: LLMUsage; promptHash: string; firstPassSites?: unknown }> {
  const sites = 'first_pass_sites' in ((schema as { properties?: object }).properties ?? {})
  const base = history
    ? buildUserMessage(prInfo, diff, fileContexts, history.previousReviews, history.developerReplies, history.changesSinceLastReview, lineNumbers, history.priorBlock)
    : buildUserMessage(prInfo, diff, fileContexts, [], [], '', lineNumbers)
  const userMessage = `${base}\n\n${briefing}`
  console.log(`Sending to ${label} reviewer (${model}, maxRetries: ${maxRetries})...`)
  // Sites are optional extras the sanitizer filters, so a malformed entry must not cost an OpenRouter resend of the whole pass.
  const { object, usage } = await createProvider(apiKey).completeStructured<{ findings: ReviewFinding[]; first_pass_sites?: unknown }>(
    systemPrompt, userMessage, schema, { model, maxTokens, maxRetries, effort: effort || undefined, ...(signal ? { signal } : {}), ...(sites ? { tolerateMissing: ['first_pass_sites'] } : {}) },
  )
  console.log(`${label[0].toUpperCase()}${label.slice(1)} received (${usage.input_tokens} in / ${usage.output_tokens} out tokens, ${object.findings?.length ?? 0} findings)`)
  // A strict:false provider can return a non-array findings; coerce so candidate assembly's .map never throws.
  const findings = Array.isArray(object.findings) ? object.findings : []
  return {
    findings: schema === BREADTH_OUTPUT_SCHEMA ? findings : findings.map(sanitizeFindingExtras), usage, promptHash: createHash('sha256').update(systemPrompt).digest('hex').slice(0, 12),
    ...(sites ? { firstPassSites: object.first_pass_sites } : {}),
  }
}

// The overlay rides a trailing system message: as user text after the cached block it suppressed pass thinking in the probes.
export async function runSharedPass(
  apiKey: string,
  model: string,
  maxRetries: number,
  maxTokens: number,
  effort: string,
  prefix: SharedPrefix,
  briefing: string,
  overlay: string,
  label: string,
  signal?: AbortSignal,
  extra?: { effortAfter?: string; keepEffort?: true },
): Promise<{ findings: ReviewFinding[]; usage: LLMUsage; promptHash: string; firstPassSites?: unknown }> {
  const sites = 'first_pass_sites' in ((prefix.schema as { properties?: object }).properties ?? {})
  const user: UserPart[] = [{ text: prefix.block, cache: true }, { text: briefing }]
  console.log(`Sending to ${label} reviewer (${model}, maxRetries: ${maxRetries}, cached prefix)...`)
  const { object, usage } = await createProvider(apiKey).completeStructured<{ findings: ReviewFinding[]; first_pass_sites?: unknown }>(
    prefix.system, user, prefix.schema,
    { model, maxTokens, maxRetries, effort: effort || undefined, ...(signal ? { signal } : {}), tolerateMissing: SHARED_PASS_TOLERATE, systemAfter: overlay, ...(prefix.sessionId ? { sessionId: prefix.sessionId } : {}), ...extra },
  )
  console.log(`${label[0].toUpperCase()}${label.slice(1)} received (${usage.input_tokens} in / ${usage.cache_read_input_tokens ?? 0} cache read / ${usage.cache_creation_input_tokens ?? 0} cache write / ${usage.output_tokens} out tokens, ${object.findings?.length ?? 0} findings)`)
  const findings = Array.isArray(object.findings) ? object.findings : []
  return {
    findings: findings.map(sanitizeFindingExtras), usage, promptHash: createHash('sha256').update(`${prefix.system}\n\n${overlay}`).digest('hex').slice(0, 12),
    ...(sites ? { firstPassSites: object.first_pass_sites } : {}),
  }
}

export async function runBreadth(
  apiKey: string,
  model: string,
  maxRetries: number,
  maxTokens: number,
  effort: string,
  prInfo: PRInfo,
  diff: string,
  fileContexts: FileContext[],
  systemPrompt: string,
  briefing: string,
  lineNumbers = false,
  label = 'breadth',
  schema?: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<{ findings: ReviewFinding[]; usage: LLMUsage; promptHash: string; firstPassSites?: unknown }> {
  const tail: [Record<string, unknown>?, AbortSignal?] = signal ? [schema ?? BREADTH_OUTPUT_SCHEMA, signal] : schema ? [schema] : []
  return runLens(apiKey, model, maxRetries, maxTokens, effort, prInfo, diff, fileContexts, systemPrompt, briefing, lineNumbers, label, ...tail)
}

function buildUserMessage(
  prInfo: PRInfo,
  diff: string,
  fileContexts: FileContext[],
  previousReviews: ReviewComment[],
  developerReplies: CommentReply[],
  changesSinceLastReview = '',
  lineNumbers = false,
  priorBlock?: string,
): string {
  const parts: string[] = []

  parts.push(`## Pull Request: ${prInfo.title}`)
  parts.push(`## Branch: ${prInfo.sourceBranch} → ${prInfo.targetBranch}`)

  if (prInfo.description) {
    parts.push(`## Description:\n${prInfo.description}`)
  }

  if (priorBlock) {
    parts.push(priorBlock)
  } else if (previousReviews.length > 0) {
    const latest = previousReviews[previousReviews.length - 1]
    parts.push(`## Previous Review by This Agent (latest of ${previousReviews.length} total):`)
    parts.push('This is the most recent review posted on an earlier revision of this PR. Acknowledge what was fixed, do not repeat issues that are now resolved, and call out anything still unaddressed.')
    // The reviewer must not treat the posted suggested fixes as review text; the reply model still sees them.
    parts.push(`### Review from ${latest.createdOn}:\n${stripOwnSections(stripOwnSuggestedFixes(latest.body, 'review'))}`)
  }

  if (developerReplies.length > 0) {
    parts.push(`## Developer Discussion on Previous Review(s):`)
    parts.push('Below is the conversation thread from previous reviews, including developer replies and the agent\'s own prior responses. IMPORTANT: If the agent previously acknowledged a finding as a false positive or accepted a developer\'s explanation, do NOT re-raise that finding. Treat the agent\'s prior conclusions as settled unless the new code changes invalidate them.')
    for (const r of developerReplies) {
      parts.push(`**${r.author}**${r.findingId ? ` [${r.findingId}]` : ''} (${r.createdOn}):\n> ${stripOwnSuggestedFixes(r.body, 'reply')}`)
    }
  }

  parts.push(renderDiff(diff, lineNumbers))

  // The full diff above is the whole PR vs target — it doesn't mark which lines are new since the
  // last review, so on re-reviews scope the actual changes so fixes are visible without inferring
  // them from the previous review's prose.
  if (changesSinceLastReview && (previousReviews.length > 0 || priorBlock)) {
    parts.push(`## Changes Since Your Last Review:\nThe diff below is ONLY the lines changed since your previous review above — use it to see exactly what was added or fixed. Credit findings these changes resolve, and assess anything new. The complete PR diff is above for full context.\n\`\`\`diff\n${lineNumbers ? numberDiffLines(changesSinceLastReview) : changesSinceLastReview}\n\`\`\``)
  }

  if (fileContexts.length > 0) parts.push(renderFileContexts(fileContexts, lineNumbers))

  return parts.join('\n\n')
}

export function renderDiff(diff: string, lineNumbers: boolean): string {
  if (!lineNumbers) return `## Diff:\n\`\`\`diff\n${diff}\n\`\`\``
  return `## Diff (each added or unchanged line starts with its line number in the new file — cite those numbers in \`lines\`):\n\`\`\`diff\n${numberDiffLines(diff)}\n\`\`\``
}

export function renderFileContexts(fileContexts: FileContext[], lineNumbers = false): string {
  const heading = lineNumbers ? '## Full file context (each line starts with its line number):' : '## Full file context:'
  return [heading, ...fileContexts.map(f => `### ${f.path}\n\`\`\`\n${lineNumbers ? numberFileLines(f.content) : f.content}\n\`\`\``)].join('\n\n')
}

function getJudgePrompt(): string {
  try {
    const __dir = dirname(fileURLToPath(import.meta.url))
    return readFileSync(join(__dir, '..', 'prompt', 'judge-prompt.txt'), 'utf-8')
  } catch {
    // @ts-ignore — injected at bundle time
    if (typeof __JUDGE_PROMPT__ !== 'undefined') return __JUDGE_PROMPT__ as string
    throw new Error('Cannot load judge prompt: file not found and no embedded copy')
  }
}

export const JUDGE_OPEN_FINDINGS = `## OPEN FINDINGS ON THIS PR

This is a re-review. The message ends with "Still Open on This PR": findings from earlier reviews whose threads are still open. They are not candidates: never return a decision for them. Decide every candidate exactly as you would without this list; an open finding is never a reason to drop, merge or downgrade a candidate.
- Step 5 changes: write \`summary\`, \`production_risk\` and \`merge_confidence\` for the PR as a whole, weighing these open findings at their listed severity together with the candidates that survive. Under NARRATIVE FIELDS, open findings count as surviving findings.
- Treat an open finding as still present unless the diff plainly shows its problem is gone; then say in \`summary\` that it appears fixed and its thread awaits resolution, and leave it out of \`production_risk\`.
- F ids (e.g. F2) are thread ids, not candidate ids: you may name an open finding by its F id in \`summary\` and \`production_risk\`.`

// Appended only when claims are sent, so a judge request without claims keeps its prompt hash.
export const JUDGE_FIXED_CLAIMS = `## FIXED CLAIMS

The message ends with "Fixed Claims to Confirm". They are not candidates: never return a candidate decision for them, and decide every candidate exactly as you would without them. For each claim, add one entry to fixed_confirmations:
- "confirmed" only when the current code in the diff shows the problem described can no longer happen on any path the finding describes. Put the line that shows it in evidence.
- "not_fixed" when the problem is still there: only part of it was fixed, it moved, or the change does not touch its cause.
- "unsure" when the shown code is not enough to tell.
A changed line near the finding is not enough on its own.`

export const JUDGE_CROSS_FILE_CLAIMS = `## CROSS-FILE FIXED CLAIMS

Some claims cite a fix in another file than the finding's. For such a claim, "confirmed" only when the change shown in that file stops the finding's problem on every path the finding describes, and the shown code makes clear that the finding's code runs through the changed code (for example its request goes through the changed interceptor, or its caller now checks first). "not_fixed" when any path the finding describes can still reach the problem. "unsure" when the shown code does not prove that the finding's code runs through the changed code. A related change elsewhere, a new helper that the finding's code does not call, or a comment is not a fix.`

// Compact findings get a block of their own, so the TERSE limit is replaced for that review.
export const JUDGE_COMPACT_TEXT = `## COMPACT FINDING TEXT

These findings are shown one per block with room for detail. For every candidate you keep, give \`rewritten_body\`: 2-4 sentences, 250-500 characters, naming the function or variable: what is wrong, what goes wrong and for whom or when (the impact), and the input or condition that triggers it. Without \`proposal\`, end with one sentence on the fix. With \`proposal\`, \`body_without_fix\` follows the same rule without the fix. This replaces the TERSE limit of 1-3 sentences for this review. No background, no hedging, no restating the code.`

const COMPACT_REWRITE_DESCRIPTION = 'For a candidate you keep: 2-4 sentences, 250-500 characters, naming the function or variable: what is wrong, the impact (what goes wrong and for whom or when) and the triggering input or condition. Without proposal, end with one sentence on the fix.'
const COMPACT_FIX_FREE_DESCRIPTION = 'Only with proposal: the same 2-4 sentences, 250-500 characters, as rewritten_body without the fix: what is wrong, the impact and the trigger. No fix, no "should", no code snippet.'

function compactTextSchema(base: Record<string, unknown>): Record<string, unknown> {
  const schema = structuredClone(base) as { properties: { decisions: { items: { properties: Record<string, { description?: string }> } } } }
  const props = schema.properties.decisions.items.properties
  props.rewritten_body.description = COMPACT_REWRITE_DESCRIPTION
  if (props.body_without_fix) props.body_without_fix.description = COMPACT_FIX_FREE_DESCRIPTION
  return schema
}

function confirmationsSchema(base: Record<string, unknown>, ids: readonly string[]): Record<string, unknown> {
  const schema = structuredClone(base) as { properties: Record<string, unknown>; required: string[] }
  schema.properties.fixed_confirmations = {
    type: 'array',
    items: {
      type: 'object',
      properties: { id: { type: 'string', enum: [...ids] }, verdict: { type: 'string', enum: ['confirmed', 'not_fixed', 'unsure'] }, evidence: { type: 'string' } },
      required: ['id', 'verdict', 'evidence'],
      additionalProperties: false,
    },
  }
  schema.required.push('fixed_confirmations')
  return schema
}

function sanitizeConfirmations(raw: unknown, ids: readonly string[]): FixConfirmation[] {
  if (!Array.isArray(raw)) return []
  const items = raw.filter((r): r is FixConfirmation => !!r && typeof r === 'object' && typeof r.id === 'string' && ids.includes(r.id) && ['confirmed', 'not_fixed', 'unsure'].includes(r.verdict))
    .map(r => ({ id: r.id, verdict: r.verdict, evidence: typeof r.evidence === 'string' ? r.evidence : '' }))
  // A judge that contradicts itself on one id is treated as unsure, so the row stays open.
  return [...new Set(items.map(i => i.id))].map(id => {
    const own = items.filter(i => i.id === id)
    return own.every(i => i.verdict === own[0].verdict) ? own[0] : { id, verdict: 'unsure' as const, evidence: '' }
  })
}

const STUB_SUMMARY_CHARS = 20
const summaryStub = (o: JudgeOutput): boolean => (typeof o.summary === 'string' ? o.summary.trim().length : 0) < STUB_SUMMARY_CHARS

const validScore = (o: JudgeOutput): boolean => typeof o.merge_confidence === 'number' && Number.isFinite(o.merge_confidence) && o.merge_confidence >= 0 && o.merge_confidence <= 100

// Per field on a double failure: decisions from the attempt that ruled on more candidates, narrative from whichever attempt has a real summary.
function mergeAttempts(first: JudgeOutput, second: JudgeOutput, undecidedFirst: number, undecidedSecond: number): JudgeOutput {
  const base = undecidedSecond <= undecidedFirst ? second : first
  const other = base === second ? first : second
  const narrative = !summaryStub(base) ? base : !summaryStub(other) ? other : undefined
  if (!narrative) return { ...base, merge_confidence: validScore(base) ? base.merge_confidence : other.merge_confidence }
  return { ...base, summary: narrative.summary, behavioral_diff: narrative.behavioral_diff, production_risk: narrative.production_risk, unresolved_questions: narrative.unresolved_questions, merge_confidence: validScore(narrative) ? narrative.merge_confidence : base.merge_confidence }
}

function degenerateReasons(o: JudgeOutput, a: JudgeAnomalies, undecidedOnly = false): string[] {
  return [...(summaryStub(o) && !undecidedOnly ? ['summary stub'] : []), ...(a.undecided > 0 ? [`${a.undecided} undecided`] : [])]
}

export async function runJudge(
  apiKey: string,
  model: string,
  maxRetries: number,
  maxTokens: number,
  effort: string,
  diff: string,
  review: ReviewObject,
  fileContexts: FileContext[] = [],
  policy: JudgePolicy = DEFAULT_JUDGE_POLICY,
  lineNumbers = false,
  breadthFrom?: number,
  options?: JudgeOptions,
  // Inline only: absent, the judge request stays byte-identical for legacy and the benchmark.
  open?: { block: string },
  // Inline only: legacy and benchmark keep one judge request per call so recorded behaviour is unchanged.
  sanityCheck: boolean | 'undecided' = false,
  // Compact inline only: open findings the reviewer says were fixed, for the judge to confirm.
  confirm?: ConfirmInput,
): Promise<JudgeResult> {
  const parts: string[] = []
  parts.push(renderDiff(diff, lineNumbers))
  if (fileContexts.length > 0) parts.push(renderFileContexts(fileContexts, lineNumbers))
  parts.push(`## Review to Validate:\n${renderCandidatesForJudge(review)}`)
  if (open) parts.push(open.block)
  if (confirm) parts.push(confirm.block)
  const userMessage = parts.join('\n\n')

  const quality = !!options?.quality
  const shownAnchors = !!options?.shownAnchors
  const proposals = !!options?.proposals
  const codeProposals = proposals && !!options?.codeProposals
  const composedPrompt = quality || shownAnchors || proposals ? composeJudgePrompt(getJudgePrompt(), { quality, shownAnchors, proposals, codeProposals }) : getJudgePrompt()
  const withOpen = open ? `${composedPrompt.trimEnd()}\n\n${JUDGE_OPEN_FINDINGS}\n` : composedPrompt
  const fixedClaims = confirm ? `${withOpen.trimEnd()}\n\n${JUDGE_FIXED_CLAIMS}\n` : withOpen
  // Only a call with a cross-file claim gets the rule, so other claim requests keep their prompt hash.
  const withClaims = confirm?.crossFile ? `${fixedClaims.trimEnd()}\n\n${JUDGE_CROSS_FILE_CLAIMS}\n` : fixedClaims
  const compactText = !!options?.compactText
  const judgePrompt = compactText ? `${withClaims.trimEnd()}\n\n${JUDGE_COMPACT_TEXT}\n` : withClaims
  const baseSchema = judgeOutputSchema(quality, shownAnchors, proposals, codeProposals)
  const plainSchema = compactText ? compactTextSchema(baseSchema) : baseSchema
  const schema = confirm ? confirmationsSchema(plainSchema, confirm.ids) : plainSchema
  const baseOpts = { model, maxTokens, maxRetries, effort: effort || undefined }
  const callOpts = confirm ? { ...baseOpts, tolerateMissing: ['fixed_confirmations'] } : baseOpts
  console.log(`Sending to judge (${model}, maxRetries: ${maxRetries}${fileContexts.length ? `, ${fileContexts.length} context file(s)` : ''})...`)
  const attempt = () => createProvider(apiKey).completeStructured<JudgeOutput>(judgePrompt, userMessage, schema, callOpts)
  const judge = (o: JudgeOutput) => applyJudgeDecisions(review.findings, o, policy, review.can_be_split, diff, breadthFrom, options)
  let { object, usage } = await attempt()

  console.log(`Judge received (${usage.input_tokens} in / ${usage.output_tokens} out tokens)`)

  let judged = judge(object)
  let sanity: JudgeSanity | undefined
  let retryRefusal: ContentFilterError | undefined
  if (sanityCheck) {
    const reasons = degenerateReasons(object, judged.anomalies, sanityCheck === 'undecided')
    if (reasons.length) {
      console.log(`  Judge output degenerate (${reasons.join(', ')}) - retrying once`)
      sanity = { retried: true, degenerate_after_retry: true, reasons }
      try {
        const second = await attempt()
        usage = sumAttempts(usage, second.usage)
        console.log(`Judge received (${second.usage.input_tokens} in / ${second.usage.output_tokens} out tokens)`)
        const retried = judge(second.object)
        const again = degenerateReasons(second.object, retried.anomalies, sanityCheck === 'undecided')
        if (again.length === 0) { object = second.object; judged = retried } else {
          object = mergeAttempts(object, second.object, judged.anomalies.undecided, retried.anomalies.undecided)
          judged = judge(object)
        }
        sanity.degenerate_after_retry = again.length > 0
        console.log(sanity.degenerate_after_retry ? `  Judge retry still degenerate (${again.join(', ')})` : '  Judge retry fine')
      } catch (err: unknown) {
        // The first attempt is still usable, so a failed retry must not discard it; any spend on the failed request is kept.
        const spent = (err as { usage?: LLMUsage }).usage
        if (spent) usage = sumAttempts(usage, spent)
        // A refusal is billed and must reach the run's content_filter record even though the first output is kept.
        if (err instanceof ContentFilterError) retryRefusal = err
        console.warn(`  Judge retry failed (${(err as Error)?.message}) - using the first output`)
      }
      if (sanity.degenerate_after_retry && summaryStub(object)) {
        // Only the app's own score can stand in for a missing one, so no valid score means the existing failure path.
        if (!validScore(object)) {
          throw Object.assign(new Error('Judge output has no usable summary or Merge Confidence after one retry'), { usage })
        }
        object = { ...object, summary: review.summary, behavioral_diff: review.behavioral_diff, production_risk: review.production_risk, unresolved_questions: review.unresolved_questions }
        judged = judge(object)
        console.log("  Judge summary replaced by the reviewer's narrative")
      }
    }
  }

  const promptHash = createHash('sha256').update(judgePrompt).digest('hex').slice(0, 12)
  return {
    text: judged.markdown, usage, notes: summarizeDecisions(judged.decisions), scores: judged.scores, promptHash,
    decisions: judged.decisions, anomalies: judged.anomalies, kept: judged.kept, render: judged.render,
    ...(judged.renderWith ? { renderWith: judged.renderWith, proposalsDropped: judged.proposalsDropped } : {}),
    ...(sanity ? { sanity } : {}),
    ...(retryRefusal ? { retryRefusal } : {}),
    ...(confirm ? { confirmations: sanitizeConfirmations((object as { fixed_confirmations?: unknown }).fixed_confirmations, confirm.ids) } : {}),
  }
}

// Claims whose judge call did not run or failed get one call of their own; a missing answer closes nothing.
export async function runFixConfirm(apiKey: string, model: string, maxRetries: number, maxTokens: number, effort: string, diff: string, confirm: ConfirmInput, lineNumbers = false): Promise<{ confirmations: FixConfirmation[]; usage: LLMUsage }> {
  const system = `You validate claims that earlier code review findings were fixed by a later change.\n\nSCOPE LOCK: use only the diff and the claims in the message; do not review anything else.\n\n${JUDGE_FIXED_CLAIMS}${confirm.crossFile ? `\n\n${JUDGE_CROSS_FILE_CLAIMS}` : ''}`
  const user = [renderDiff(diff, lineNumbers), confirm.block].join('\n\n')
  const schema = confirmationsSchema({ type: 'object', properties: {}, required: [], additionalProperties: false }, confirm.ids)
  const { object, usage } = await createProvider(apiKey).completeStructured<{ fixed_confirmations?: unknown }>(system, user, schema, { model, maxTokens, maxRetries, effort: effort || undefined, tolerateMissing: ['fixed_confirmations'] })
  return { confirmations: sanitizeConfirmations(object?.fixed_confirmations, confirm.ids), usage }
}

export interface FixRegenProposal { id: string; proposal: string; bodyWithoutFix?: string }

const FIX_REGEN_SYSTEM = `You write suggested fixes for open findings of an earlier code review.

SCOPE LOCK: use only the diff, the file contents and the findings in the message. Do not review anything else and do not report new findings. The findings are already decided: treat every one as kept, and read the finding text in the "Open Findings to Fix" block as the finding.

${PROPOSAL_CODE}`

// Compact view only: one call for open findings whose fix a push removed; no proposal means no fix.
export async function runFixRegen(apiKey: string, model: string, maxRetries: number, maxTokens: number, effort: string, diff: string, fileContexts: FileContext[], input: ConfirmInput, lineNumbers = false): Promise<{ proposals: FixRegenProposal[]; usage: LLMUsage }> {
  const user = [renderDiff(diff, lineNumbers), ...(fileContexts.length > 0 ? [renderFileContexts(fileContexts, lineNumbers)] : []), input.block].join('\n\n')
  const props = structuredClone(PROPOSAL_CODE_DECISION_PROPERTIES)
  const schema = {
    type: 'object',
    properties: { fixes: { type: 'array', items: { type: 'object', properties: { id: { type: 'string', enum: [...input.ids] }, ...props }, required: ['id'], additionalProperties: false } } },
    required: ['fixes'],
    additionalProperties: false,
  }
  const { object, usage } = await createProvider(apiKey).completeStructured<{ fixes?: unknown }>(FIX_REGEN_SYSTEM, user, schema, { model, maxTokens, maxRetries, effort: effort || undefined, tolerateMissing: ['fixes'] })
  const proposals: FixRegenProposal[] = []
  for (const r of Array.isArray(object?.fixes) ? object.fixes as Array<Record<string, unknown>> : []) {
    if (!r || typeof r.id !== 'string' || !input.ids.includes(r.id) || proposals.some(p => p.id === r.id)) continue
    const proposal = sanitizeCodeProposal(r.proposal)
    if (proposal) proposals.push({ id: r.id, proposal, ...(typeof r.body_without_fix === 'string' ? { bodyWithoutFix: r.body_without_fix } : {}) })
  }
  return { proposals, usage }
}

export function getReplyPrompt(): string {
  try {
    const __dir = dirname(fileURLToPath(import.meta.url))
    return readFileSync(join(__dir, '..', 'prompt', 'reply-prompt.txt'), 'utf-8')
  } catch {
    // @ts-ignore — injected at bundle time
    if (typeof __REPLY_PROMPT__ !== 'undefined') return __REPLY_PROMPT__ as string
    throw new Error('Cannot load reply prompt: file not found and no embedded copy')
  }
}

// Unmentioned chatter is only context, so a long thread must not grow the reply payload without bound.
const CONTEXT_REPLY_MAX = 10
const CONTEXT_REPLY_CHARS = 4000

export async function runCommentResponse(
  apiKey: string,
  model: string,
  maxRetries: number,
  diff: string,
  originalReview: string,
  replies: CommentReply[],
  contextReplies?: CommentReply[]
): Promise<ModelResult> {
  const parts: string[] = []
  parts.push(`## Your Original Review:\n${originalReview}`)
  parts.push(`## Diff:\n\`\`\`diff\n${diff}\n\`\`\``)
  if (contextReplies?.length) {
    const rows = contextReplies.map(r => `**${r.author}** (${r.createdOn}):\n> ${r.body}`)
    let from = Math.max(0, rows.length - CONTEXT_REPLY_MAX)
    while (from < rows.length - 1 && rows.slice(from).join('\n').length > CONTEXT_REPLY_CHARS) from++
    const kept = rows.slice(from)
    // The newest row survives the drop loop whole, so a single huge comment is cut to the cap here.
    if (kept.length === 1 && kept[0].length > CONTEXT_REPLY_CHARS) kept[0] = `${kept[0].slice(0, CONTEXT_REPLY_CHARS)}…[truncated]`
    parts.push(`## Other replies (context only, do not answer):`)
    if (from > 0) parts.push(`${from} earlier comment${from === 1 ? '' : 's'} omitted.`)
    parts.push(...kept)
  }
  parts.push(`## Developer Replies (answer all of these):`)
  for (const r of replies) {
    parts.push(`**${r.author}** (${r.createdOn}):\n> ${r.body}`)
  }
  const userMessage = parts.join('\n\n')

  console.log(`Sending reply request to the model (${model}, maxRetries: ${maxRetries})...`)
  const { text, usage } = await createProvider(apiKey).complete(getReplyPrompt(), userMessage, { model, maxTokens: REPLY_MAX_TOKENS, maxRetries })

  console.log(`Reply received (${usage.input_tokens} in / ${usage.output_tokens} out tokens)`)

  return { text, usage }
}
