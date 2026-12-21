import type { ReviewContext, State } from '../review/types.js'
import type { LLMUsage } from '../llm/shared.js'

export interface InlineDeps {
  transition: (state: State, ctx: ReviewContext) => Promise<State>
  markHeadChecked: (ctx: ReviewContext) => void
  narrowTargetMergeDelta: (ctx: ReviewContext, base: string, head: string, delta: string) => Promise<string | null>
}

export interface InlineEngine {
  step(state: State, ctx: ReviewContext, deps: InlineDeps): Promise<State>
  prior?: { block: string }
  priorFor(files: string[]): { block: string } | undefined
  judgeOpen?: { block: string }
  judgeOpenFor?(files: string[]): { block: string } | undefined
  replyUsage?: LLMUsage
  openAnchors?: Array<{ file: string; lines?: string }>
  compact?: boolean
  claimIdsFor?(files?: string[]): string[]
  outsideIdsFor?(files: string[]): string[]
  confirmFor?(input: { priorStatus?: PriorStatus[]; noChange?: boolean; candidates: ReadonlyArray<{ title: string; file?: string; lines?: string }>; files?: string[] }): { block: string; ids: string[]; crossFile?: true } | undefined
  noteConfirmations?(ids: readonly string[], entries: readonly Confirmation[] | undefined): void
  record(): InlineRecord
}

export interface PriorStatus { id: string; status: 'fixed' | 'still_open'; evidence: string; evidence_file?: string; bundle?: readonly string[] }
export interface Confirmation { id: string; verdict: 'confirmed' | 'not_fixed' | 'unsure'; evidence: string }

export interface CompactRecord {
  rows: { open: number; fixed: number; ignored: number }
  new: number
  reopened: number
  ledger_entries: number
  dropped: number
  ledger_full?: true
  unlisted: number
  untracked_run?: number
  thread_full?: true
  salvaged?: true
  refreshed?: true
  summary?: true
  summary_url?: string
  history_event?: { mode: 'events' | 'footer'; status: 'posted' | 'exists' | 'failed' | 'uncertain' | 'not_written' | 'dry_run' | 'unsupported'; target?: 'summary_reply' | 'timeline'; n?: number; id?: string; reason?: 'lookup' | 'refused' | 'error' }
  migrated?: 'v1'
  state_invalid?: string
  cap?: { limit: number; shown: number; parked: string[]; untracked: number }
  trim?: { steps: number[]; retired: string[] }
  fixes?: { rendered: number; fresh: number; carried: number; rejected: number; trimmed: number; skipped?: 'unbalanced' | 'fence' }
  fixed_claims: Array<{ id: string; accepted: boolean; reason: string; evidence_file?: string; detail?: 'comment' | 'moved'; window?: 'delta' | 'since_found'; widen?: { status: string; found?: string; delta_reason: 'g2' | 'g3' } }>
  fixed_widen?: { eligible: number; tried: number; gate_ok: number; confirmed: number; capped: number }
  fixed_confirm_since_found?: { status: 'succeeded' | 'failed' | 'refused'; model: string; claims: number; tokens: { input: number; output: number } | null; cost_usd: number | null }
  cross_file_fixes?: true
  reply_guard?: { stripped: Array<{ ids: string[]; claim: string; action?: true; text: string }>; outcome: string[]; state_ids: string[]; provisional?: string[] }
  answer_corrected?: 'edited' | 'failed'
  regen_skipped?: string[]
  fix_regen?: { status: 'succeeded' | 'failed' | 'refused'; model: string; requested: number; accepted: number; tokens: { input: number; output: number } | null; cost_usd: number | null }
  fixed_confirm?: { status: 'succeeded' | 'failed' | 'refused'; model: string; tokens: { input: number; output: number } | null; cost_usd: number | null }
  decisions: Array<{ id: string; action: string; comment_id: string; matched_by: string; accepted: boolean; reason: string; quote_sentences?: 2 | 3 }>
}

export type Severity = 'HIGH' | 'MEDIUM' | 'LOW'

export interface ThreadEntry {
  id: string
  k: number
  severity: Severity
  title: string
  gist: string
  file: string
  lines?: string
  openedAt: string
  markerAt?: string
  anchor?: { path: string; line?: number }
  was?: string
  rootId: string
  url: string
  resolved: boolean
  humanComments: number
  titleless?: true
  compact?: true
  block?: true
}

export interface SummaryState { n: number; commits: string[] }

export interface Listed { severity: string; title: string; gist: string; file?: string; lines?: string }

export type SummaryOnlyReason = 'low' | 'no_line' | 'out_of_hunk' | 'old_side' | 'over_cap' | 'duplicate'

export type InlineOutcome =
  | 'written' | 'write_failed' | 'replies_only' | 'dedup' | 'skipped' | 'incoherent_no_change' | 'write_uncertain' | 'force_invalidate_failed'
  | 'head_moved_skip' | 'head_moved_partial' | 'head_check_failed' | 'concurrent_run' | 'identity_unavailable' | 'identity_mismatch' | 'dry_run'

export interface InlineRecord {
  active: boolean
  reason?: 'unsupported_vcs' | 'benchmark' | 'legacy_pr' | 'threads_unsupported' | 'untrusted_summary'
  continued?: 'flag_off' | 'view_setting'
  inherited?: true
  completed?: boolean
  outcome?: InlineOutcome
  identity?: 'api' | 'setting' | 'unavailable'
  summary_check?: 'valid' | 'tampered' | 'missing'
  summary?: 'created' | 'edited' | 'not_written'
  roots?: { posted: number; failed: number; summary_only: Record<SummaryOnlyReason, number> }
  suppressed?: { open_duplicate: number; resolved: number; in_run_duplicate: number }
  raised_over_resolved?: number
  answers?: { threads: number; posted: number; failed: number; deferred_cap: number; limit_notes: number; summary: number }
  reply_usage?: { model: string; input_tokens: number; output_tokens: number; cost_usd: number } | null
  untrusted_markers?: number
  writes_reconciled?: number
  rows_collapsed?: number
  head_moved_at?: string
  footer_lines_removed?: number
  section_rows_hidden?: number
  view?: 'compact'
  compact?: CompactRecord
}
