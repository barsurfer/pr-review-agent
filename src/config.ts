import 'dotenv/config'
import { tableContextWindow, EFFORT_LEVELS } from './llm/model-id.js'
import { parseReplyMode } from './review/reply-mode.js'

function required(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`Missing required environment variable: ${name}`)
  return value
}

function optional(name: string, defaultValue: string): string {
  return process.env[name] ?? defaultValue
}

// A set-but-empty new name still wins, matching optional(): JUDGE_MODEL='' disables the judge.
function renamed(newName: string, oldName: string, defaultValue: string): string {
  const next = process.env[newName]
  const old = process.env[oldName]
  if (next !== undefined && old !== undefined && next !== old) console.warn(`${newName} and ${oldName} are both set and differ - using ${newName}`)
  return next ?? old ?? defaultValue
}

// An unknown level reads as off: an invalid per-message effort would 400 every cached pass.
function cachedPassEffort(): string {
  const value = optional('CACHED_PASS_EFFORT', '').trim()
  if (value && !EFFORT_LEVELS.includes(value)) {
    console.warn(`CACHED_PASS_EFFORT=${value} is not one of ${EFFORT_LEVELS.join('|')} - ignoring it`)
    return ''
  }
  return value
}

const INLINE_HIDE_VALUES = ['model', 'confidence'] as const
export type InlineHide = typeof INLINE_HIDE_VALUES[number]

// CI passes unset parameters as empty strings, so empty must mean the default, and a typo must not silently turn the feature off.
function trueUnlessFalse(name: string): boolean {
  const value = optional(name, '').trim()
  if (value === '' || value === 'true') return true
  if (value === 'false') return false
  console.warn(`${name}=${value} is not true or false - using the default (true)`)
  return true
}

// Only `true` (trimmed) turns it on, so CI passing an empty or mistyped value never enables it.
function falseUnlessTrue(name: string): boolean {
  const value = optional(name, '').trim()
  if (value !== '' && value !== 'true' && value !== 'false') console.warn(`${name}=${value} is not true or false - using the default (false)`)
  return value === 'true'
}

// Anything but `compact` means threads, so a typo can never move a PR onto the new view.
function parseInlineView(value: string): 'threads' | 'compact' {
  const v = value.trim().toLowerCase()
  if (v === 'compact') return 'compact'
  if (v !== '' && v !== 'threads') console.warn(`INLINE_VIEW=${value.trim()} is not threads or compact - using threads`)
  return 'threads'
}

function parseHistoryMode(value: string): 'footer' | 'events' {
  const v = value.trim().toLowerCase()
  if (v === 'events') return 'events'
  if (v !== '' && v !== 'footer') console.warn(`COMPACT_HISTORY=${value.trim()} is not footer or events - using footer`)
  return 'footer'
}

function parseInlineHide(value: string): InlineHide[] {
  const wanted = [...new Set(value.split(',').map(p => p.trim().toLowerCase()).filter(Boolean))]
  const unknown = wanted.filter(v => !(INLINE_HIDE_VALUES as readonly string[]).includes(v))
  if (unknown.length) console.warn(`INLINE_HIDE: ignoring unknown value(s) ${unknown.join(', ')} (known: ${INLINE_HIDE_VALUES.join(', ')})`)
  return wanted.filter((v): v is InlineHide => !unknown.includes(v))
}

// CI passes unset parameters as empty strings, and parseInt('') is NaN, which would silently disable a threshold compared against it.
function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback
}

function nonNegativeOr(value: number, fallback: number): number {
  return Number.isFinite(value) && value >= 0 ? value : fallback
}

// Same fallback as reviewbench/entrypoint.mjs, so the breadth time guard and the kill agree on the deadline.
function positiveOr(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? value : fallback
}

// Shared by the comma-list env vars and the branch-list CLI overrides, so all parse a value identically.
export function parseBranchList(value: string): string[] {
  return value.split(',').map(p => p.trim()).filter(Boolean)
}

// Models outside the built-in table fall back to 200K; src/llm/context-window.ts can do better for a CLI run.
export function modelContextWindow(model: string): number {
  return tableContextWindow(model) ?? 200_000
}

// Which LLM backend the reviewer/judge use; the seam (src/llm/provider.ts) makes a second provider
// a new impl, not a re-plumb. Anthropic is the native SDK; OpenRouter is the OpenAI-compatible gateway.
const llmProvider = optional('LLM_PROVIDER', 'anthropic') as 'anthropic' | 'openrouter' | 'codex-cli'

// OpenRouter prefers OPENROUTER_API_KEY, else reuses a non-empty ANTHROPIC_API_KEY slot (warned) so a
// run can use a registered bench/CI secret slot that only exposes that name. Anthropic keeps the exact
// ANTHROPIC_API_KEY throw that the entrypoint test and ReviewBench fail-safe rely on.
function resolveLlmApiKey(provider: 'anthropic' | 'openrouter' | 'codex-cli'): string {
  if (provider === 'codex-cli') return ''
  if (provider !== 'openrouter') return required('ANTHROPIC_API_KEY')
  const key = optional('OPENROUTER_API_KEY', '')
  if (key) return key
  const fallback = optional('ANTHROPIC_API_KEY', '')
  if (fallback) {
    console.warn('OPENROUTER_API_KEY not set — using the ANTHROPIC_API_KEY slot as the OpenRouter key')
    return fallback
  }
  throw new Error('Missing required environment variable: OPENROUTER_API_KEY (or ANTHROPIC_API_KEY as a fallback)')
}

export const config = {
  vcsProvider: optional('VCS_PROVIDER', 'bitbucket') as 'bitbucket' | 'github' | 'gitlab' | 'azure' | 'reviewbench',

  llmProvider,
  llmApiKey: resolveLlmApiKey(llmProvider),

  bitbucket: {
    baseUrl: optional('BITBUCKET_BASE_URL', 'https://api.bitbucket.org/2.0'),
    workspace: optional('BITBUCKET_WORKSPACE', ''),
    username: optional('BITBUCKET_USERNAME', ''),
    token: optional('BITBUCKET_TOKEN', ''),
  },

  // Azure DevOps (experimental / WIP). baseUrl defaults to cloud Services; point it at
  // an on-prem Server collection URL for self-hosted. org may be aliased by --workspace.
  azure: {
    baseUrl: optional('AZURE_BASE_URL', 'https://dev.azure.com'),
    org: optional('AZURE_ORG', ''),
    project: optional('AZURE_PROJECT', ''),
    pat: optional('AZURE_PAT', ''),
    accessToken: optional('AZURE_ACCESS_TOKEN', ''),   // OAuth Bearer (e.g. pipeline System.AccessToken); preferred over PAT
  },

  // GitHub (same-repo PRs). owner may be aliased by --workspace; point baseUrl at <host>/api/v3 for GHE.
  github: {
    baseUrl: optional('GITHUB_BASE_URL', 'https://api.github.com'),
    owner: optional('GITHUB_OWNER', ''),
    token: optional('GITHUB_TOKEN', ''),
  },

  // OpenRouter (OpenAI-compatible gateway, when LLM_PROVIDER=openrouter). The key rides llmApiKey;
  // model slugs come from REVIEW_MODEL/JUDGE_MODEL (e.g. anthropic/claude-sonnet-5, openai/gpt-...).
  openrouter: {
    baseUrl: optional('OPENROUTER_BASE_URL', 'https://openrouter.ai/api/v1'),
    // Attribution: HTTP-Referer must be non-empty or usage never appears in the OpenRouter dashboard/rankings.
    referer: optional('OPENROUTER_REFERER', 'https://github.com/barsurfer/pr-review-agent'),
    title: optional('OPENROUTER_TITLE', 'pr-review-agent'),
  },

  anthropic: {
    // Sent as the anthropic-workspace-id header; a user-scoped key (sk-ant-usr-…) 400s without it.
    workspaceId: optional('ANTHROPIC_WORKSPACE_ID', ''),
    model: renamed('REVIEW_MODEL', 'CLAUDE_MODEL', 'claude-haiku-4-5-20251001'),
    // ReviewBench passes the registered model endpoint here; empty keeps the SDK default.
    baseUrl: optional('RB_MODEL_BASE_URL', ''),
    maxRetries: parseInt(optional('MAX_RETRIES', '3'), 10),
    maxInputTokens: parseInt(optional('MAX_INPUT_TOKENS', '250000'), 10),
    // Output-token cap for reviewer + judge. The Claude 5 family thinks by default and that
    // counts against this budget, so too low a cap truncates (16k cut off Sonnet 5 mid-review).
    maxTokens: parseInt(optional('MAX_OUTPUT_TOKENS', '32000'), 10),
    // Breadth, second-look and lens cap only, so a long extra pass can't also loosen the reviewer's or judge's bound; unset, 0 or invalid = MAX_OUTPUT_TOKENS.
    extraPassMaxTokens: positiveOr(parseInt(optional('EXTRA_PASS_MAX_OUTPUT_TOKENS', '0'), 10), 0),
    // Replaces the reviewer's window and stands in for any other model the window table lacks (contextWindowFor); 0 = off.
    modelContextTokens: parseInt(optional('MODEL_CONTEXT_TOKENS', '0'), 10),
  },

  judge: {
    model: renamed('JUDGE_MODEL', 'JUDGING_MODEL', 'claude-sonnet-5'),   // on by default; set empty to disable
    maxRetries: parseInt(optional('MAX_RETRIES', '3'), 10),
    effort: optional('JUDGE_EFFORT', ''),   // output_config.effort; empty = model default (unsent)
    // Off by default: each keeps findings today's judge drops, so turning one on means more (mostly LOW) comments.
    policy: {
      keepMinor: optional('ENABLE_JUDGE_KEEP_MINOR', 'false') === 'true',
      keepUnverified: optional('ENABLE_JUDGE_KEEP_UNVERIFIED', 'false') === 'true',
      keepTestGaps: optional('ENABLE_JUDGE_KEEP_TEST_GAPS', 'false') === 'true',
      // Off by default: drops validated findings the judge itself scored as unlikely.
      consistency: optional('ENABLE_JUDGE_CONSISTENCY', 'false') === 'true',
    },
    // Off by default: sending the reviewer's file context roughly doubles judge input tokens.
    fileContext: optional('ENABLE_JUDGE_FILE_CONTEXT', 'false') === 'true',
    // Off by default: narrow low_value evidence check, same-file duplicate validation and guarded per-file expansion; still one judge call.
    quality: optional('ENABLE_JUDGE_QUALITY', 'false') === 'true',
    // Off by default: lets breadth/second-look/judge anchors land on unchanged lines the model was actually shown.
    shownAnchors: optional('ENABLE_JUDGE_SHOWN_CONTEXT_ANCHORS', 'false') === 'true',
    // Off by default: extra judge output tokens per kept finding.
    proposals: optional('ENABLE_JUDGE_PROPOSALS', 'false') === 'true',
    // Off by default: it changes the judge prompt and posts code whose fix quality is unmeasured.
    suggestedFixes: optional('ENABLE_SUGGESTED_FIXES', 'false') === 'true',
  },

  // Off by default: a second reviewer-sized call. Model and effort resolve through breadthPass() (empty → the reviewer's).
  breadth: {
    enabled: optional('ENABLE_BREADTH_REVIEW', 'false') === 'true',
    model: optional('BREADTH_MODEL', ''),
    effort: optional('BREADTH_EFFORT', ''),
    minFiles: finiteOr(parseInt(optional('BREADTH_MIN_FILES', '5'), 10), 5),
    minUntouched: finiteOr(parseInt(optional('BREADTH_MIN_UNTOUCHED', '3'), 10), 3),
    benchmarkDeadlineSeconds: positiveOr(Number(optional('BENCHMARK_DEADLINE_SECONDS', '840')), 840),
    // Time kept for the judge after the pass deadline: a full 64k answer at the ~250 tok/s benchmark judges measured end to end.
    judgeReserveSeconds: 270,
    // Off by default: pick the listed untouched targets by subsystem diversity and substance instead of diff order.
    priorityTargets: optional('ENABLE_BREADTH_PRIORITY_TARGETS', 'false') === 'true',
    // Off by default; acts only under --benchmark: aborts an extra-pass call in time for the judge to finish before the kill.
    passDeadline: optional('ENABLE_BENCHMARK_PASS_DEADLINE', 'false') === 'true',
  },

  // Off by default (each lens is another reviewer-sized call); the list stays raw so a benchmark label can overwrite it after load.
  lenses: {
    enabled: optional('ENABLE_LENSES', 'false') === 'true',
    list: optional('LENSES', ''),
    model: optional('LENS_MODEL', ''),
    recommend: optional('ENABLE_LENS_RECOMMENDATION', 'false') === 'true',
    // Unset or empty = each lens's default placement; none = every lens in Findings; a list = exactly those lenses get a section of their own.
    sections: optional('LENS_SECTIONS', '').trim(),
    // On by default with a kill switch: false restores lenses skipping every re-review.
    everyReview: trueUnlessFalse('ENABLE_LENS_REREVIEW'),
  } as { enabled: boolean; list: string; model: string; recommend: boolean; sections?: string; everyReview?: boolean },

  agentIdentity: process.env.AGENT_IDENTITY || process.env.BITBUCKET_USERNAME || 'Claude',
  // Reviewed repo slug — set from --repo-slug at runtime; sent as OpenRouter's `user` for segmentation.
  repoSlug: optional('REPO_SLUG', ''),

  reply: {
    mode: parseReplyMode(optional('REPLY_MODE', '')),
    maxComments: parseInt(optional('MAX_REPLY_COMMENTS', '5'), 10),
    // Answering a dev question needs less than reviewer-grade depth; route replies to a cheaper model. Empty = reviewer model.
    model: optional('REPLY_MODEL', ''),
    // Off by default (Bitbucket only): skip replying to a dev comment @-directed solely at someone else.
    skipDirectedElsewhere: optional('SKIP_DIRECTED_REPLIES', 'false') === 'true',
    // Off by default: a new review resets the reply budget, and a question that meets the limit gets a one-time note.
    limitPerReview: optional('ENABLE_REPLY_LIMIT_PER_REVIEW', 'false') === 'true',
    // Inline engine only: per-thread answer budget; unset, malformed or negative falls back to 5, 0 = unlimited.
    maxFindingReplies: nonNegativeOr(parseInt(optional('MAX_FINDING_REPLIES', '5'), 10), 5),
  },

  trigger: {
    event: optional('TRIGGER_EVENT', '').trim(),
    commentAuthor: optional('TRIGGER_COMMENT_AUTHOR', '').trim(),
    ignoreCommentAuthors: parseBranchList(optional('IGNORE_COMMENT_AUTHORS', '')),
  },

  triggerEventKind: optional('TRIGGER_EVENT_KIND', '').trim(),

  review: {
    // Off by default: findings become inline threads plus one signed summary (Bitbucket only) instead of the legacy review comment.
    inlineReviews: optional('ENABLE_INLINE_REVIEWS', 'false') === 'true',
    // Off by default: LOW findings also get inline threads instead of summary-only rows.
    inlineLowThreads: trueUnlessFalse('ENABLE_INLINE_LOW_THREADS'),
    // Overrides the adapter's identity lookup; empty = use the lookup.
    inlineAgentAccountId: optional('AGENT_ACCOUNT_ID', '').trim(),
    inlineHide: parseInlineHide(optional('INLINE_HIDE', '')),
    inlineView: parseInlineView(optional('INLINE_VIEW', '')),
    compactSummary: falseUnlessTrue('COMPACT_SUMMARY'),
    compactCrossFileFixes: falseUnlessTrue('COMPACT_CROSS_FILE_FIXES'),
    compactHistory: parseHistoryMode(optional('COMPACT_HISTORY', '')),
    maxFindings: parseInt(optional('MAX_FINDINGS', '0'), 10),   // 0 = unlimited
    splitCheck: optional('ENABLE_SPLIT_CHECK', 'true') !== 'false',
    todoScan: optional('ENABLE_TODO_SCAN', 'true') !== 'false',
    effort: optional('REVIEW_EFFORT', ''),   // output_config.effort; empty = model default (unsent)
    // Off by default: each bundle costs a reviewer + judge call, so a huge PR is a real spend.
    bundledReview: optional('ENABLE_BUNDLED_REVIEW', 'false') === 'true',
    maxBundles: parseInt(optional('MAX_BUNDLES', '8'), 10),   // 0 = unlimited
    // Off by default: lets the reviewer emit real-but-minor findings; posting them still needs ENABLE_JUDGE_KEEP_MINOR (policy drops minor otherwise).
    enableNitpicks: optional('ENABLE_NITPICKS', 'false') === 'true',
    // Off by default: a second reviewer pass over files that already got findings, excluding known ones, to lift recall.
    secondLook: optional('ENABLE_SECOND_LOOK', 'false') === 'true',
    // Off by default: second-look also re-reads files that only the breadth pass flagged.
    secondLookBreadthTargets: optional('ENABLE_SECOND_LOOK_BREADTH_TARGETS', 'false') === 'true',
    // Off by default: it lengthens the second-look prompt, and in benchmark mode asks the extra passes for other places with the same defect.
    highImpact: optional('ENABLE_HIGH_IMPACT', 'false') === 'true',
    // Off by default; acts only under --benchmark: breadth and second-look name other sites of first-pass findings as extra rows.
    firstPassSites: optional('ENABLE_FIRST_PASS_SITES', 'false') === 'true',
    // Off by default: a first review's eligible extra passes read the reviewer's prompt and PR context from a 5-minute prompt cache.
    promptCache: optional('ENABLE_PROMPT_CACHE', 'false') === 'true',
    // Unset by default: cached extra passes send this effort as a per-message change after the cached block, so the cache still reads.
    cachedPassEffort: cachedPassEffort(),
    // On by default: without numbered lines ~40% of findings carried no line; set false to send the raw diff/context (saves the per-line gutter tokens).
    lineNumbers: optional('ENABLE_LINE_NUMBERS', 'true') !== 'false',
    // On by default with a kill switch: false always reviews the full delta after a target merge.
    targetMergeCheck: optional('ENABLE_TARGET_MERGE_CHECK', 'true') !== 'false',
    // On by default with a kill switch: false restores the 3/24/96 s lookup on one 30 s budget and reports a failed lookup like a missing file.
    instructionsLookupRetry: optional('ENABLE_INSTRUCTIONS_LOOKUP_RETRY', 'true') !== 'false',
  },

  context: {
    maxFiles: parseInt(optional('MAX_CONTEXT_FILES', '20'), 10),
    maxFileLines: parseInt(optional('MAX_FILE_LINES', '500'), 10),
  },

  skipSourceBranches: parseBranchList(optional('SKIP_SOURCE_BRANCHES', 'main,master,release/*,hotfix/*')),

  skipTargetBranches: parseBranchList(optional('SKIP_TARGET_BRANCHES', 'main,master')),

  // Skipping stacked PRs until they are retargeted gives them one review instead of one per push.
  onlyTargetBranches: parseBranchList(optional('ONLY_TARGET_BRANCHES', '')),

  lastCheckedCommit: optional('LAST_CHECKED_COMMIT', '').trim(),

  usageRecordFile: optional('USAGE_RECORD_FILE', '').trim(),

  // Logging-only opt-in: the usage record gains a token_metrics block only on the exact string true.
  tokenMetrics: optional('ENABLE_TOKEN_METRICS', 'false') === 'true',

  benchmarkCounterpartRows: optional('ENABLE_BENCHMARK_COUNTERPART_ROWS', 'false') === 'true',

  diffExcludePatterns: optional('DIFF_EXCLUDE_PATTERNS', '*.lock,package-lock.json,yarn.lock,pnpm-lock.yaml,*.json,*.spec.ts')
    .split(',')
    .map(p => p.trim())
    .filter(Boolean),

  thresholds: {
    minChangedFiles: parseInt(optional('MIN_CHANGED_FILES', '0'), 10),
    maxChangedFiles: parseInt(optional('MAX_CHANGED_FILES', '200'), 10),
    minChangedLines: parseInt(optional('MIN_CHANGED_LINES', '0'), 10),
    maxChangedLines: parseInt(optional('MAX_CHANGED_LINES', '3000'), 10),
  },
}

export function validateBitbucketConfig(): void {
  if (!config.bitbucket.workspace) throw new Error('Missing required environment variable: BITBUCKET_WORKSPACE')
  if (!config.bitbucket.username) throw new Error('Missing required environment variable: BITBUCKET_USERNAME')
  if (!config.bitbucket.token) throw new Error('Missing required environment variable: BITBUCKET_TOKEN')
}

export function validateGitHubConfig(): void {
  if (!config.github.owner) throw new Error('Missing required environment variable: GITHUB_OWNER')
  if (!config.github.token) throw new Error('Missing required environment variable: GITHUB_TOKEN')
}

export function validateAzureConfig(): void {
  if (!config.azure.org) throw new Error('Missing required environment variable: AZURE_ORG')
  if (!config.azure.project) throw new Error('Missing required environment variable: AZURE_PROJECT')
  // At least one credential: AZURE_ACCESS_TOKEN (Bearer) or AZURE_PAT (Basic).
  if (!config.azure.pat && !config.azure.accessToken) {
    throw new Error('Missing required environment variable: AZURE_PAT or AZURE_ACCESS_TOKEN')
  }
}
