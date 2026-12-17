import type { MarkedThread } from '../vcs/adapter.js'
import { parseLineRange } from '../review/findings-output.js'
import { splitDiffByFile } from '../review/bundler.js'
import { isTrusted } from './identity.js'
import { parseAnswerMarker } from './markers.js'
import { mapLine, matches, parseDeltaMap, type DeltaMap } from './match.js'
import { flatPath } from './reviewer-list.js'
import { sanitizeTitle } from './rows.js'
import { isClosed, isOpen, parseRecorded, type Finding } from './compact-rows.js'
import type { Severity, ThreadEntry } from './types.js'

export const MAX_PRIOR_ROWS = 40
export const NEAR_FIX = 3
const MIN_EVIDENCE = 12
const RANK: Record<Severity, number> = { HIGH: 2, MEDIUM: 1, LOW: 0 }

export const entryOf = (f: Finding): ThreadEntry => ({
  id: f.id, k: f.k, severity: f.severity, title: f.title ?? '', gist: f.body ?? '', file: f.file ?? '', ...(f.lines ? { lines: f.lines } : {}),
  openedAt: f.base ?? '', rootId: '', url: '', resolved: f.status === 'ignored', humanComments: 0, compact: true as const, ...(f.title === undefined ? { titleless: true as const } : {}),
})

export const where = (f: Finding): string => (f.file ? `${flatPath(f.file)}${f.lines ? `:${f.lines}` : ''} · ` : '')
export const oneLine = (t: string): string => t.replace(/\s+/g, ' ').trim()

// Rows without a title carry too little to be shown to the model, so only titled findings are listed.
export function priorBlock(findings: readonly Finding[], n: number, commit: string, files?: readonly string[], opts?: { allOpen?: boolean }): { block: string; ids: string[] } | undefined {
  const keep = (f: Finding): boolean => f.title !== undefined && (!files || (f.file !== undefined && files.includes(f.file)))
  // A fix in another bundle's file can only be claimed by a reviewer that sees the row.
  const keepOpen = (f: Finding): boolean => (opts?.allOpen ? f.title !== undefined : keep(f))
  const line = (f: Finding): string => {
    const gist = f.body ? `: ${oneLine(f.body).slice(0, 160)}` : ''
    return `[${f.id}] ${f.severity} · ${where(f)}${sanitizeTitle(f.title ?? '')}${gist}`
  }
  const rank = (a: Finding, b: Finding): number => RANK[b.severity] - RANK[a.severity] || b.k - a.k
  const open = findings.filter(f => keepOpen(f) && isOpen(f)).sort(rank).slice(0, MAX_PRIOR_ROWS)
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

export interface DeltaLine { sign: '+' | '-'; no: number; text: string }

export function deltaLines(section: string): DeltaLine[] {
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

interface HunkLine { kind: ' ' | '+' | '-'; text: string; o: number; n: number }

function sectionHunks(section: string): HunkLine[][] {
  const hunks: HunkLine[][] = []
  let cur: HunkLine[] | undefined
  let o = 0
  let n = 0
  for (const raw of section.split('\n')) {
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(raw)
    if (h) { o = Number(h[1]); n = Number(h[2]); cur = []; hunks.push(cur); continue }
    if (!cur || raw.startsWith('\\')) continue
    const kind = raw.startsWith('-') ? '-' : raw.startsWith('+') ? '+' : ' '
    cur.push({ kind, text: raw.slice(1).replace(/\s+/g, ' ').trim(), o, n })
    if (kind !== '+') o++
    if (kind !== '-') n++
  }
  return hunks
}

// Only lines that occur exactly once on each side are compared, so an appended or duplicated line cannot fake or hide a swap.
function reorderPositions(hunk: HunkLine[], quote: string, inWindow: (o: number, n: number) => boolean): Array<{ o: number; n: number }> {
  // Blank and comment lines, block comments included, move freely with their code, so they say nothing about order.
  const codeOf = (side: HunkLine[]): HunkLine[] => {
    // Block-comment membership is read over the whole side, so comment lines kept as context count too.
    const inBlock = new Set<HunkLine>()
    let open: string | null = null
    for (const l of side) {
      const r = scanBlocks(l.text, open)
      open = r.open
      if (r.startedIn || r.open !== null) inBlock.add(l)
    }
    return side.filter(l => l.text !== '' && !COMMENT_START.test(l.text) && !inBlock.has(l))
  }
  const oldSide = codeOf(hunk.filter(l => l.kind !== '+'))
  const newSide = codeOf(hunk.filter(l => l.kind !== '-'))
  const tally = (ls: HunkLine[]): Map<string, number> => ls.reduce((m, l) => m.set(l.text, (m.get(l.text) ?? 0) + 1), new Map<string, number>())
  const [co, cn] = [tally(oldSide), tally(newSide)]
  const posOf = (ls: HunkLine[], key: 'o' | 'n'): Map<string, number> => new Map(ls.map(l => [l.text, l[key]]))
  const [po, pn] = [posOf(oldSide, 'o'), posOf(newSide, 'n')]
  // A line that moved to or from far outside the finding says nothing about the order around it.
  const common = (ls: HunkLine[]): HunkLine[] => ls.filter(l => co.get(l.text) === 1 && cn.get(l.text) === 1 && inWindow(po.get(l.text)!, pn.get(l.text)!))
  const [oldC, newC] = [common(oldSide), common(newSide)]
  const at = (ls: HunkLine[]): number[] => ls.flatMap((l, i) => (l.text === quote ? [i] : []))
  const before = (ls: HunkLine[], i: number): string => ls.slice(0, i).map(l => l.text).sort().join('\n')
  const [oi, ni] = [at(oldC), at(newC)]
  return oi.flatMap((i, t) => (before(oldC, i) !== before(newC, ni[t]) ? [{ o: oldC[i].o, n: newC[ni[t]].n }] : []))
}

export type GateReason = 'g1' | 'g2' | 'g3' | 'g4' | 'ok'
export interface GateResult { id: string; reason: GateReason; evidence: string; file?: string; section?: string; evidenceFile?: string; evidenceSection?: string; rowContext?: string; detail?: 'comment' | 'moved' }

export interface GateInput {
  claims: ReadonlyArray<{ id: string; evidence: string; evidence_file?: string; bundle?: readonly string[] }>
  prDiff?: string
  rows: ReadonlyMap<string, Finding>
  deltaDiff: string
  deltaBase: string
  candidates: ReadonlyArray<{ title: string; file?: string; lines?: string }>
}

const COMMENT_START = /^(?:\/\/|\/\*|\*|#(?!(?:include|define|if|ifdef|ifndef|endif|else|elif|region|endregion|pragma)\b)|<!--|-->|--|'|REM\b|"""|''')/i
const BLOCKS: ReadonlyArray<readonly [string, string]> = [['/*', '*/'], ['<!--', '-->'], ['"""', '"""'], ["'''", "'''"]]

function scanBlocks(text: string, open: string | null): { open: string | null; code: string; startedIn: boolean } {
  const startedIn = open !== null
  let code = ''
  let i = 0
  while (i < text.length) {
    if (open) {
      const j = text.indexOf(open, i)
      if (j < 0) break
      i = j + open.length
      open = null
      continue
    }
    let at = -1
    let opener: readonly [string, string] = BLOCKS[0]
    for (const b of BLOCKS) {
      const j = text.indexOf(b[0], i)
      if (j >= 0 && (at < 0 || j < at)) { at = j; opener = b }
    }
    if (at < 0) { code += text.slice(i); break }
    code += text.slice(i, at)
    i = at + opener[0].length
    open = opener[1]
  }
  return { open, code, startedIn }
}

// Per side, the changed line numbers that open, sit inside or close a block comment; a hunk that starts inside a comment opened above it cannot be seen.
function blockCommentLines(section: string): Record<'+' | '-', Set<number>> {
  const hunks: Array<Array<{ kind: ' ' | '+' | '-'; text: string; o: number; n: number }>> = []
  let cur: (typeof hunks)[number] | undefined
  let o = 0
  let n = 0
  for (const raw of section.split('\n')) {
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(raw)
    if (h) { o = Number(h[1]); n = Number(h[2]); cur = []; hunks.push(cur); continue }
    if (!cur || raw.startsWith('\\')) continue
    const kind = raw.startsWith('-') ? '-' : raw.startsWith('+') ? '+' : ' '
    cur.push({ kind, text: raw.slice(1), o, n })
    if (kind !== '+') o++
    if (kind !== '-') n++
  }
  const out = { '+': new Set<number>(), '-': new Set<number>() }
  for (const side of ['+', '-'] as const) {
    for (const hunk of hunks) {
      let open: string | null = null
      for (const l of hunk) {
        if (l.kind !== ' ' && l.kind !== side) continue
        const r = scanBlocks(l.text, open)
        open = r.open
        if (l.kind === side && (r.startedIn || r.open !== null || r.code.trim() === '')) out[side].add(side === '+' ? l.n : l.o)
      }
    }
  }
  return out
}

const stripPath = (p: string): string => p.trim().replace(/`/g, '').replace(/\\/g, '/').replace(/^(?:a\/|b\/|\.\/|\/)/, '')

// The model copies a path from a diff header, so it may carry a prefix, a backslash or only its tail.
export function resolveEvidencePath(raw: string, dm: DeltaMap, sections: ReadonlyMap<string, string>): string | undefined {
  const p = stripPath(raw)
  if (!p) return undefined
  if (sections.has(p)) return p
  const renamed = dm.get(p)?.newPath
  if (renamed && sections.has(renamed)) return renamed
  const tails = [...sections.keys()].filter(k => k.endsWith('/' + p))
  return tails.length === 1 ? tails[0] : undefined
}

export function gateClaims(input: GateInput): GateResult[] {
  const dm = parseDeltaMap(input.deltaDiff)
  const sections = splitDiffByFile(input.deltaDiff)
  const everyLine = (): DeltaLine[] => [...sections.values()].flatMap(deltaLines)
  return input.claims.map(c => {
    const row = input.rows.get(c.id)
    const rawFile = c.evidence_file?.trim() ?? ''
    const evPath = rawFile ? resolveEvidencePath(rawFile, dm, sections) : undefined
    const named = rawFile ? { evidenceFile: evPath ?? rawFile.slice(0, 200) } : {}
    const fail = (reason: GateReason, detail?: 'comment' | 'moved'): GateResult => ({ id: c.id, reason, evidence: c.evidence, ...named, ...(detail ? { detail } : {}) })
    const range = parseLineRange(row?.lines)
    if (!row || !isOpen(row) || !row.file || !range) return fail('g2')
    if (rawFile && !evPath) return fail('g2')
    const rowPath = dm.get(row.file)?.newPath ?? row.file
    const cross = !!evPath && evPath !== rowPath
    const file = dm.get(row.file)
    const section = file ? sections.get(file.newPath) : undefined
    if (!cross && (!file || section === undefined)) return fail('g2')
    const evidenceSection = cross ? sections.get(evPath!) : undefined
    // A bundle reviewer only sees its own delta, so evidence outside it is not something it can have read.
    if (c.bundle && !c.bundle.includes(cross ? evPath! : rowPath)) return fail('g2')
    if (cross) {
      const target = [...dm.values()].find(f => f.newPath === evPath)
      if (evidenceSection === undefined || !target || target.deleted || target.devNull) return fail('g2')
    }
    const quote = gutterless(c.evidence)
    if (quote.length < MIN_EVIDENCE || row.base !== input.deltaBase) return fail('g3')
    const mapped = mapLine(dm, row.file, row.lines)
    const prSection = cross && input.prDiff !== undefined ? splitDiffByFile(input.prDiff).get(rowPath) : undefined
    const rowContext = prSection !== undefined && mapped?.line !== undefined ? headContext(prSection, `${mapped.line}-${mapped.end ?? mapped.line}`) : undefined
    // The judge cannot confirm a fix without the finding's code in front of it.
    if (cross && input.prDiff !== undefined && !rowContext) return fail('g2')
    const lines = deltaLines(cross ? evidenceSection! : section!)
    const hunks = sectionHunks(cross ? evidenceSection! : section!)
    const quoted = hunks.filter(h => h.some(l => l.text === quote))
    // The same text removed and added is a reformat or a move, not a fix.
    const reformatted = lines.some(l => l.sign === '-' && l.text === quote) && lines.some(l => l.sign === '+' && l.text === quote)
    if (cross) {
      if (reformatted) return fail('g3')
      const same = lines.filter(l => l.text === quote)
      if (same.length === 0) return fail('g3')
      // The same line leaving one place and arriving in another is a move, not a fix.
      const all = everyLine()
      const unmoved = same.filter(l => !all.some(x => x.text === quote && x.sign !== l.sign))
      if (unmoved.length === 0) return fail('g3', 'moved')
      // A comment in another file describes a fix; it is not one.
      if (COMMENT_START.test(quote)) return fail('g3', 'comment')
      const inBlock = blockCommentLines(evidenceSection!)
      if (unmoved.every(l => inBlock[l.sign].has(l.no))) return fail('g3', 'comment')
    } else {
      const newFrom = mapped?.line ?? range.start
      const newTo = mapped?.end ?? range.end
      const near = (v: number, from: number, to: number): boolean => v >= from - NEAR_FIX && v <= to + NEAR_FIX
      const nearLine = (l: HunkLine): boolean => (l.kind === '-' ? near(l.o, range.start, range.end) : near(l.n, newFrom, newTo))
      const reordered = (h: HunkLine[]): boolean => reorderPositions(h, quote, (o, n) => near(o, range.start, range.end) && near(n, newFrom, newTo)).length > 0
      // Only a reorder done right at the finding is a fix with the same text on both sides.
      if (reformatted && !quoted.some(reordered)) return fail('g3')
      const hit = quoted.some(reordered) || hunks.some(h => h.some(l => l.kind !== ' ' && l.text === quote && nearLine(l)))
      if (!hit) return fail('g3')
    }
    const loc = mapped ? { file: mapped.file, ...(mapped.line !== undefined ? { line: mapped.line } : {}), g: mapped.g, mapped: true } : { file: row.file, line: range.start, g: 0, mapped: false }
    const reported = input.candidates.some(cand => matches({ entry: entryOf(row), loc }, cand, 'open'))
    if (reported) return fail('g4')
    if (cross) return { id: c.id, reason: 'ok', evidence: c.evidence, file: rowPath, section: section ?? '', ...named, evidenceSection: evidenceSection!, ...(rowContext ? { rowContext } : {}) }
    return { id: c.id, reason: 'ok', evidence: c.evidence, file: file!.newPath, section: section!, ...named }
  })
}

// Eligible only when the delta rejected the claim for want of its quote, which an earlier push can explain.
export function notInDelta(claim: { evidence: string; evidence_file?: string }, row: Finding | undefined, deltaDiff: string, deltaBase: string, prDiff?: string): { cross: boolean } | undefined {
  if (!row || !isOpen(row) || !row.file || !parseLineRange(row.lines) || row.base !== deltaBase) return undefined
  const quote = gutterless(claim.evidence)
  if (quote.length < MIN_EVIDENCE) return undefined
  const dm = parseDeltaMap(deltaDiff)
  const sections = splitDiffByFile(deltaDiff)
  const changed = (path: string): boolean => { const s = sections.get(path); return s !== undefined && deltaLines(s).some(l => l.text === quote) }
  const rowPath = dm.get(row.file)?.newPath ?? row.file
  const raw = claim.evidence_file?.trim() ?? ''
  let cross = false
  if (raw) {
    const evPath = resolveEvidencePath(raw, dm, sections) ?? (prDiff ? resolveEvidencePath(raw, dm, splitDiffByFile(prDiff)) : undefined)
    if (!evPath) return undefined
    cross = evPath !== rowPath
    if (cross && changed(evPath)) return undefined
  }
  return !cross && changed(rowPath) ? undefined : { cross }
}

export const CONTEXT_PAD = 8
export const CONTEXT_MAX_LINES = 40
export const CONTEXT_MAX_CHARS = 4000

// The PR diff carries only changed lines and their neighbours, so this is what is known of an unchanged row file at head.
export function headContext(prSection: string, lines: string | undefined): string | undefined {
  const range = parseLineRange(lines)
  if (!range) return undefined
  const out: string[] = []
  let n = 0
  let inHunk = false
  // The section's closing newline is no line of the file.
  for (const raw of prSection.replace(/\r?\n$/, '').split('\n')) {
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(raw)
    if (h) { n = Number(h[1]); inHunk = true; continue }
    if (!inHunk || raw.startsWith('\\') || raw.startsWith('-')) continue
    if (raw.startsWith('+') || raw.startsWith(' ') || raw === '') {
      if (n >= range.start - CONTEXT_PAD && n <= range.end + CONTEXT_PAD) out.push(`${n} ${raw.slice(1)}`)
      n++
    }
  }
  const kept: string[] = []
  let chars = 0
  for (const l of out.slice(0, CONTEXT_MAX_LINES)) {
    if (chars + l.length + 1 > CONTEXT_MAX_CHARS) break
    kept.push(l)
    chars += l.length + 1
  }
  return kept.length > 0 ? kept.join('\n') : undefined
}

const fenceOf = (text: string): string => '`'.repeat(Math.max(3, ...(text.match(/`+/g) ?? []).map(m => m.length + 1)))

export function regenBlock(rows: readonly Finding[]): string {
  const parts = rows.map(r => `### ${r.id} · ${r.severity} · ${where(r).replace(/ · $/, '')}\n${sanitizeTitle(r.title ?? '')}: ${oneLine(r.body ?? '')}`)
  return ['## Open Findings to Fix', 'Open findings from earlier reviews, in files this push changed. Give a fix for each against the code as it reads now; leave one out when no concrete change can be named.', ...parts].join('\n')
}

export const diffFence = (section: string): string => {
  const fence = fenceOf(section)
  return `${fence}diff\n${section.trimEnd()}\n${fence}`
}

// One claim cites a file's section in full; later claims on the same file point back to it, so the block does not grow with the claim count.
function evidenceLines(shown: Map<string, string>, id: string, file: string, section: string): string[] {
  const first = shown.get(file)
  if (first) return [`Changes since that commit in ${file} (where the reviewer says the fix is): the same section as under ${first} above.`]
  shown.set(file, id)
  return [`Changes since that commit in ${file} (where the reviewer says the fix is):`, diffFence(section)]
}

export function confirmBlock(accepted: ReadonlyArray<{ row: Finding; evidence: string; section: string; base: string; evidenceFile?: string; evidenceSection?: string; rowContext?: string }>): string {
  const shown = new Map<string, string>()
  const parts = accepted.map(({ row, evidence, section, base, evidenceFile, evidenceSection, rowContext }) => {
    const rowFile = flatPath(row.file ?? '')
    const cross = evidenceFile !== undefined && evidenceSection !== undefined
    return [
      `### ${row.id} · ${row.severity} · ${where(row).replace(/ · $/, '')} (as of ${base})`,
      `${sanitizeTitle(row.title ?? '')}: ${oneLine(row.body ?? '')}`,
      `Reviewer's evidence (a changed line${cross ? ` in ${flatPath(evidenceFile)}` : ''}): \`${evidence.replace(/`/g, "'")}\``,
      ...(cross && section === '' ? [`No changes since that commit in ${rowFile}.`] : [`Changes since that commit in ${rowFile}:`, diffFence(section)]),
      ...(cross && rowContext ? [`Current code at the finding${section === '' ? ' (unchanged since that commit)' : ''}, line number then code:`, diffFence(rowContext)] : []),
      ...(cross ? evidenceLines(shown, row.id, flatPath(evidenceFile), evidenceSection) : []),
    ].join('\n')
  })
  return ['## Fixed Claims to Confirm', 'Open findings from earlier reviews that the reviewer says the latest changes fixed. They are not candidates.', ...parts].join('\n')
}
