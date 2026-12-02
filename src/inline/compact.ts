import type { MarkedThread } from '../vcs/adapter.js'
import { parseLineRange } from '../review/findings-output.js'
import { splitDiffByFile } from '../review/bundler.js'
import { isTrusted } from './identity.js'
import { parseAnswerMarker } from './markers.js'
import { mapLine, matches, parseDeltaMap } from './match.js'
import { flatPath } from './reviewer-list.js'
import { sanitizeTitle } from './rows.js'
import { isClosed, isOpen, parseRecorded, type Finding } from './compact-rows.js'
import type { Severity, ThreadEntry } from './types.js'

export const MAX_PRIOR_ROWS = 40
const NEAR_FIX = 3
const MIN_EVIDENCE = 12
const RANK: Record<Severity, number> = { HIGH: 2, MEDIUM: 1, LOW: 0 }

export const entryOf = (f: Finding): ThreadEntry => ({
  id: f.id, k: f.k, severity: f.severity, title: f.title ?? '', gist: f.body ?? '', file: f.file ?? '', ...(f.lines ? { lines: f.lines } : {}),
  openedAt: f.base ?? '', rootId: '', url: '', resolved: f.status === 'ignored', humanComments: 0, compact: true as const, ...(f.title === undefined ? { titleless: true as const } : {}),
})

const where = (f: Finding): string => (f.file ? `${flatPath(f.file)}${f.lines ? `:${f.lines}` : ''} · ` : '')
const oneLine = (t: string): string => t.replace(/\s+/g, ' ').trim()

// Rows without a title carry too little to be shown to the model, so only titled findings are listed.
export function priorBlock(findings: readonly Finding[], n: number, commit: string, files?: readonly string[]): { block: string; ids: string[] } | undefined {
  const keep = (f: Finding): boolean => f.title !== undefined && (!files || (f.file !== undefined && files.includes(f.file)))
  const line = (f: Finding): string => {
    const gist = f.body ? `: ${oneLine(f.body).slice(0, 160)}` : ''
    return `[${f.id}] ${f.severity} · ${where(f)}${sanitizeTitle(f.title ?? '')}${gist}`
  }
  const rank = (a: Finding, b: Finding): number => RANK[b.severity] - RANK[a.severity] || b.k - a.k
  const open = findings.filter(f => keep(f) && isOpen(f)).sort(rank).slice(0, MAX_PRIOR_ROWS)
  const ignored = findings.filter(f => keep(f) && f.status === 'ignored').sort(rank).slice(0, Math.max(0, MAX_PRIOR_ROWS - open.length))
  if (open.length + ignored.length === 0) return undefined
  const out = [`## Already Reported on This PR (Review #${n}, commit ${commit}):`]
  if (open.length) out.push('These findings are already listed with the ids shown; do not report them again, even if still present:', ...open.map(line))
  if (ignored.length) out.push('A developer decided not to change these; report one again only if it is now more severe than listed:', ...ignored.map(line))
  return { block: out.join('\n'), ids: open.map(f => f.id) }
}

export interface Answer { id: string; body: string }

// A decision lives in the answer that recorded it, so an unapplied one is re-applied from the answer alone.
export function applyDecision(f: Finding, d: { action: 'ignored' | 'reopened'; by: string; quote: string }, completed: number): boolean {
  if (d.action === 'ignored' && isOpen(f)) {
    Object.assign(f, { status: 'ignored', by: d.by, closed: completed, reason: d.quote })
    return true
  }
  if (d.action === 'reopened' && (isClosed(f) || f.status === 'ignored')) {
    Object.assign(f, { status: 'reopened', by: d.by, closed: completed })
    delete f.evidence
    delete f.reason
    return true
  }
  return false
}

export function foldRecorded(findings: Finding[], answers: readonly Answer[], seen: number, completed: number): { seen: number; applied: number } {
  let top = seen
  let applied = 0
  for (const a of [...answers].filter(x => Number(x.id) > seen).sort((x, y) => Number(x.id) - Number(y.id))) {
    const decisions = parseRecorded(a.body)
    if (decisions.length === 0) continue
    top = Math.max(top, Number(a.id))
    for (const d of decisions) {
      const f = findings.find(x => x.id === d.id)
      if (f && applyDecision(f, d, completed)) applied++
    }
  }
  return { seen: top, applied }
}

export function summaryAnswers(threads: readonly MarkedThread[], summaryRootId: string | undefined, ids: readonly string[]): Answer[] {
  const root = threads.find(t => t.root.id === summaryRootId)
  return (root?.comments ?? []).filter(c => isTrusted(ids, c.authorIds) && parseAnswerMarker(c.body)?.target === 'summary').map(c => ({ id: c.id, body: c.body }))
}

export const gutterless = (t: string): string => t.replace(/^\s*\d*\s?/, '').replace(/^[+-]/, '').replace(/\s+/g, ' ').trim()

interface DeltaLine { sign: '+' | '-'; no: number; text: string }

function deltaLines(section: string): DeltaLine[] {
  const out: DeltaLine[] = []
  let o = 0
  let n = 0
  let inHunk = false
  for (const raw of section.split('\n')) {
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(raw)
    if (h) { o = Number(h[1]); n = Number(h[2]); inHunk = true; continue }
    if (!inHunk || raw.startsWith('\\')) continue
    if (raw.startsWith('-')) out.push({ sign: '-', no: o++, text: raw.slice(1).replace(/\s+/g, ' ').trim() })
    else if (raw.startsWith('+')) out.push({ sign: '+', no: n++, text: raw.slice(1).replace(/\s+/g, ' ').trim() })
    else if (raw.startsWith(' ') || raw === '') { o++; n++ }
  }
  return out
}

export type GateReason = 'g1' | 'g2' | 'g3' | 'g4' | 'ok'
export interface GateResult { id: string; reason: GateReason; evidence: string; file?: string; section?: string }

export interface GateInput {
  claims: ReadonlyArray<{ id: string; evidence: string }>
  rows: ReadonlyMap<string, Finding>
  deltaDiff: string
  deltaBase: string
  candidates: ReadonlyArray<{ title: string; file?: string; lines?: string }>
}

export function gateClaims(input: GateInput): GateResult[] {
  const dm = parseDeltaMap(input.deltaDiff)
  const sections = splitDiffByFile(input.deltaDiff)
  return input.claims.map(c => {
    const row = input.rows.get(c.id)
    const fail = (reason: GateReason): GateResult => ({ id: c.id, reason, evidence: c.evidence })
    const range = parseLineRange(row?.lines)
    if (!row || !isOpen(row) || !row.file || !range) return fail('g2')
    const file = dm.get(row.file)
    const section = file ? sections.get(file.newPath) : undefined
    if (!file || section === undefined) return fail('g2')
    const quote = gutterless(c.evidence)
    if (quote.length < MIN_EVIDENCE || row.base !== input.deltaBase) return fail('g3')
    const mapped = mapLine(dm, row.file, row.lines)
    const lines = deltaLines(section)
    // The same text removed and added is a reformat, not a fix.
    if (lines.some(l => l.sign === '-' && l.text === quote) && lines.some(l => l.sign === '+' && l.text === quote)) return fail('g3')
    const hit = lines.some(l => {
      if (l.text !== quote) return false
      const [from, to] = l.sign === '-' ? [range.start, range.end] : [mapped?.line ?? range.start, mapped?.end ?? range.end]
      return l.no >= from - NEAR_FIX && l.no <= to + NEAR_FIX
    })
    if (!hit) return fail('g3')
    const loc = mapped ? { file: mapped.file, ...(mapped.line !== undefined ? { line: mapped.line } : {}), g: mapped.g, mapped: true } : { file: row.file, line: range.start, g: 0, mapped: false }
    const reported = input.candidates.some(cand => matches({ entry: entryOf(row), loc }, cand, 'open'))
    return reported ? fail('g4') : { id: c.id, reason: 'ok', evidence: c.evidence, file: file.newPath, section }
  })
}

const fenceOf = (text: string): string => '`'.repeat(Math.max(3, ...(text.match(/`+/g) ?? []).map(m => m.length + 1)))

export function regenBlock(rows: readonly Finding[]): string {
  const parts = rows.map(r => `### ${r.id} · ${r.severity} · ${where(r).replace(/ · $/, '')}\n${sanitizeTitle(r.title ?? '')}: ${oneLine(r.body ?? '')}`)
  return ['## Open Findings to Fix', 'Open findings from earlier reviews, in files this push changed. Give a fix for each against the code as it reads now; leave one out when no concrete change can be named.', ...parts].join('\n')
}

export function confirmBlock(accepted: ReadonlyArray<{ row: Finding; evidence: string; section: string; base: string }>): string {
  const parts = accepted.map(({ row, evidence, section, base }) => {
    const fence = fenceOf(section)
    return [
      `### ${row.id} · ${row.severity} · ${where(row).replace(/ · $/, '')} (as of ${base})`,
      `${sanitizeTitle(row.title ?? '')}: ${oneLine(row.body ?? '')}`,
      `Reviewer's evidence (a changed line): \`${evidence.replace(/`/g, "'")}\``,
      `Changes since that commit in ${flatPath(row.file ?? '')}:`,
      `${fence}diff\n${section.trimEnd()}\n${fence}`,
    ].join('\n')
  })
  return ['## Fixed Claims to Confirm', 'Open findings from earlier reviews that the reviewer says the latest changes fixed. They are not candidates.', ...parts].join('\n')
}
