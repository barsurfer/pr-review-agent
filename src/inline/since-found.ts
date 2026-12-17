import { gateClaims, deltaLines, diffFence, entryOf, gutterless, oneLine, where, CONTEXT_MAX_CHARS, CONTEXT_MAX_LINES, CONTEXT_PAD, NEAR_FIX, type GateResult } from './compact.js'
import type { Finding } from './compact-rows.js'
import { mapLine, matches, parseDeltaMap, type DeltaMap } from './match.js'
import { sanitizeTitle } from './rows.js'

export type WidenStatus =
  | 'ok' | 'g2' | 'g3' | 'g4' | 'not_present' | 'ambiguous_map' | 'no_found_commit' | 'same_window' | 'unsupported' | 'found_unreachable'
  | 'fetch_failed' | 'no_file_at_found' | 'no_file_at_head' | 'too_large' | 'binary' | 'reopened' | 'not_open' | 'cross_file' | 'bundled'
  | 'excluded' | 'no_judge' | 'capped' | 'base_unreachable' | 'deadline'

export const WIDEN_CAP = 5
export const MAX_SIDE_CHARS = 400_000
export const MAX_EXCERPT_CHARS = 20_000
const EXCERPT_PAD = 8

export interface Span { start: number; end: number }

const spanOf = (m: { line?: number; end?: number } | null): Span | undefined => (m?.line === undefined ? undefined : { start: m.line, end: m.end ?? m.line })
export const rangeText = (w: Span): string => (w.end > w.start ? `${w.start}-${w.end}` : String(w.start))
const norm = (t: string): string => t.replace(/\s+/g, ' ').trim()

// Swapping the signs is what lets the head window be walked back to the found commit with the same line map.
export function invertSection(patch: string): string {
  const out: string[] = []
  let inHunk = false
  let from: string | undefined
  const bare = (p: string): string => p.replace(/^[ab]\//, '')
  const side = (p: string, prefix: string): string => (p === '/dev/null' ? p : `${prefix}${bare(p)}`)
  for (const raw of patch.split('\n')) {
    const h = /^@@ -(\d+(?:,\d+)?) \+(\d+(?:,\d+)?) @@/.exec(raw)
    if (h) { inHunk = true; out.push(`@@ -${h[2]} +${h[1]} @@`); continue }
    if (inHunk) { out.push(raw.startsWith('+') ? `-${raw.slice(1)}` : raw.startsWith('-') ? `+${raw.slice(1)}` : raw); continue }
    const g = /^diff --git a\/(.+?) b\/(.+)$/.exec(raw)
    if (g) out.push(`diff --git a/${g[2]} b/${g[1]}`)
    else if (raw.startsWith('--- ')) from = raw.slice(4)
    else if (raw.startsWith('+++ ')) out.push(`--- ${side(raw.slice(4), 'a/')}`, `+++ ${side(from ?? '/dev/null', 'b/')}`)
    else out.push(raw)
  }
  return out.join('\n')
}

export interface SinceFoundWindows { head: Span & { g: number }; found: Span }

// Inversion is lossy (removed lines share one target), so a window that does not round-trip within the usual fix distance is refused.
export function sinceFoundWindows(deltaMap: DeltaMap, row: Finding, patch: string, headPath: string, headLines: number): SinceFoundWindows | 'ambiguous_map' {
  const m = row.file ? mapLine(deltaMap, row.file, row.lines) : null
  const head = spanOf(m)
  if (!m || !head) return 'ambiguous_map'
  // A window outside the file, or one far wider than the judge is shown, cannot be a real location.
  if (head.start < 1 || head.start > head.end || head.end > headLines || head.end - head.start > 2 * CONTEXT_MAX_LINES) return 'ambiguous_map'
  const found = spanOf(mapLine(parseDeltaMap(invertSection(patch)), headPath, rangeText(head)))
  if (!found || found.start > found.end) return 'ambiguous_map'
  const back = spanOf(mapLine(parseDeltaMap(patch), row.file!, rangeText(found)))
  if (!back || Math.abs(back.start - head.start) > NEAR_FIX || Math.abs(back.end - head.end) > NEAR_FIX) return 'ambiguous_map'
  return { head: { ...head, g: m.g }, found }
}

export function sinceFoundGate(row: Finding, evidence: string, patch: string, found: Span, candidates: ReadonlyArray<{ title: string; file?: string; lines?: string }>): GateResult {
  const opened = row.opened!
  return gateClaims({ claims: [{ id: row.id, evidence }], rows: new Map([[row.id, { ...row, base: opened, lines: rangeText(found) }]]), deltaDiff: patch, deltaBase: opened, candidates })[0]
}

// The round-tripped location the gate used can drift from the real one, so a re-report is also matched against the real head window.
export function reportedAtHead(row: Finding, loc: { file: string; line: number; g: number }, candidates: ReadonlyArray<{ title: string; file?: string; lines?: string }>): boolean {
  return candidates.some(c => matches({ entry: entryOf(row), loc: { ...loc, mapped: true } }, c, 'open'))
}

export function stillPresent(patch: string, evidence: string, head: Span, headContent: string): boolean {
  const quote = gutterless(evidence)
  const hits = deltaLines(patch).filter(l => l.text === quote)
  const lines = headContent.split(/\r?\n/)
  const added = hits.filter(l => l.sign === '+')
  // An addition outside the window is a move, so it must never fall back to the removal-only reading.
  if (added.length > 0) return added.some(l => l.no >= head.start - NEAR_FIX && l.no <= head.end + NEAR_FIX && norm(lines[l.no - 1] ?? '') === quote)
  const near = lines.slice(Math.max(0, head.start - 1 - NEAR_FIX), head.end + NEAR_FIX).some(t => norm(t) === quote)
  // The gate only lets a quote with no changed line through as an unchanged reorder participant, which must sit at the window.
  return hits.some(l => l.sign === '-') ? !near : near
}

export function sinceFoundExcerpt(patch: string, found: Span, head: Span): string | undefined {
  const lines = patch.replace(/\n$/, '').split('\n')
  const first = lines.findIndex(l => l.startsWith('@@'))
  if (first < 0) return undefined
  const hunks: string[][] = []
  for (const l of lines.slice(first)) {
    if (l.startsWith('@@')) hunks.push([])
    hunks[hunks.length - 1].push(l)
  }
  const hits = (from: number, len: number, w: Span): boolean => from <= w.end + EXCERPT_PAD && from + Math.max(len, 1) - 1 >= w.start - EXCERPT_PAD
  const near = hunks.filter(h => {
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(h[0])
    return !!m && (hits(Number(m[1]), m[2] === undefined ? 1 : Number(m[2]), found) || hits(Number(m[3]), m[4] === undefined ? 1 : Number(m[4]), head))
  })
  const text = [...lines.slice(0, first), ...(near.length > 0 ? near : hunks).flat()].join('\n')
  return text.length > MAX_EXCERPT_CHARS ? undefined : text
}

// The window itself comes first and context grows outward; undefined when the window alone does not fit.
export function currentCode(content: string, head: Span): string | undefined {
  const lines = content.split(/\r?\n/)
  const at = (n: number): string => `${n} ${lines[n - 1]}`
  const picked = new Set<number>()
  let chars = 0
  const take = (n: number): boolean => {
    if (n < 1 || n > lines.length || picked.has(n)) return true
    if (picked.size >= CONTEXT_MAX_LINES || chars + at(n).length + 1 > CONTEXT_MAX_CHARS) return false
    picked.add(n)
    chars += at(n).length + 1
    return true
  }
  for (let n = head.start; n <= head.end; n++) if (!take(n)) return undefined
  for (let d = 1; d <= CONTEXT_PAD; d++) if (!take(head.start - d) || !take(head.end + d)) break
  return [...picked].sort((a, b) => a - b).map(at).join('\n')
}

export interface SinceFoundItem { row: Finding; evidence: string; found: string; head: string; excerpt: string; code: string }

// The heading is the one JUDGE_FIXED_CLAIMS names, so the shared judge prompt applies unchanged.
export function sinceFoundBlock(items: readonly SinceFoundItem[]): string {
  const parts = items.map(({ row, evidence, found, head, excerpt, code }) => [
    `### ${row.id} · ${row.severity} · ${where(row).replace(/ · $/, '')} (as of ${found.slice(0, 7)})`,
    `${sanitizeTitle(row.title ?? '')}: ${oneLine(row.body ?? '')}`,
    `Reviewer's evidence (a changed line): \`${evidence.replace(/`/g, "'")}\``,
    `Changes since the finding was raised (${found.slice(0, 7)}..${head.slice(0, 7)}):`,
    diffFence(excerpt),
    'Current code at the finding, line number then code:',
    diffFence(code),
  ].join('\n'))
  return ['## Fixed Claims to Confirm', 'Open findings from earlier reviews that the reviewer says changes since the finding was raised fixed. They are not candidates.', ...parts].join('\n')
}

export interface SinceFoundCheck { deltaMap: DeltaMap; row: Finding; evidence: string; patch: string; headPath: string; headContent: string; candidates: ReadonlyArray<{ title: string; file?: string; lines?: string }> }

export function checkSinceFound(a: SinceFoundCheck): { status: WidenStatus; excerpt?: string; code?: string } {
  const w = sinceFoundWindows(a.deltaMap, a.row, a.patch, a.headPath, a.headContent.replace(/\r?\n$/, '').split(/\r?\n/).length)
  if (w === 'ambiguous_map') return { status: w }
  const gated = sinceFoundGate(a.row, a.evidence, a.patch, w.found, a.candidates)
  if (gated.reason !== 'ok') return { status: gated.reason === 'g1' ? 'g2' : gated.reason }
  if (reportedAtHead(a.row, { file: a.headPath, line: w.head.start, g: w.head.g }, a.candidates)) return { status: 'g4' }
  if (!stillPresent(a.patch, a.evidence, w.head, a.headContent)) return { status: 'not_present' }
  const excerpt = sinceFoundExcerpt(a.patch, w.found, w.head)
  const code = currentCode(a.headContent, w.head)
  return excerpt === undefined || code === undefined ? { status: 'too_large' } : { status: 'ok', excerpt, code }
}
