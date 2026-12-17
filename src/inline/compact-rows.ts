import { splitSuggestedFixes } from '../review/suggested-fix.js'
import { sanitizeTitle, LOC_RE } from './rows.js'
import { splitAnyState } from './state.js'
import type { StateV2 } from './markers.js'
import type { Severity } from './types.js'

export const COMPACT_HEADER = '### Review findings'
export type HelpMode = 'on' | 'mention'

export const helpLine = (mode: HelpMode): string => mode === 'on'
  ? '*Reply here to ask about a finding or to skip it, e.g. "F1 is intended because …". To undo, say "F1 still applies".*'
  : '*Reply here and @mention this bot to ask about a finding or to skip it, e.g. "F1 is intended because …". To undo, say "F1 still applies". Without a mention the bot does not answer or change anything.*'
// Summaries written by v0.0.68 and earlier carry this line; it only has to be recognised so it gets replaced.
export const LEGACY_HELP_LINE = '*Mention this bot in a reply to ask about a finding or to say you will not change it.*'
// A mode switch or a wording change must rewrite the help line even when nothing else changed.
export const helpIsStale = (body: string, mode: HelpMode | 'off', hasRows: boolean): boolean =>
  mode !== 'off' && hasRows ? !body.includes(helpLine(mode)) : [helpLine('on'), helpLine('mention'), LEGACY_HELP_LINE].some(l => body.includes(l))
export const DISCLAIMER = '*AI-generated findings; a human reviewer makes the final call.*'
export const NOTES_HEADING = '**Original text of fixed, ignored and parked findings**'
export const TITLELESS = '(title not recorded)'
export const PARKED_HEADING = '**Not listed (limit 20)**'
export const OPEN_CAP = 20
export const MAX_FINDING_NUMBER = 999_999
// Parked rows come back on their own; untracked ones only if a later review finds them again.
export function hiddenLine(parked: number, untracked: number): string {
  const n = parked + untracked
  const noun = `${n} more finding${n === 1 ? '' : 's'}`
  if (untracked === 0) return `${noun} ${n === 1 ? 'is' : 'are'} listed below and will be shown once these are addressed.`
  if (parked === 0) return `${noun} will be re-reported once these are addressed.`
  return `${noun} (${parked} listed below; ${untracked} will be re-reported once these are addressed).`
}

// The engine writes the open count; only the composer knows how many open rows ended up listed, parked or untracked.
export function historyWithCounts(text: string, listed: number, parked: number, untracked: number): string {
  const parts = text.split(' · ')
  const at = parts.findIndex(p => /^[0-9]+ open$/.test(p))
  if (parked > 0) {
    if (at >= 0) parts[at] = `${parts[at]} (${listed} listed, ${parked} parked)`
    else parts.push(`${parked} parked`)
  }
  if (untracked > 0) parts.push(`${untracked} found but not tracked`)
  return parts.join(' · ')
}

// With nothing open, "shown once these are addressed" would promise a list that never comes.
export const untrackedLine = (n: number): string => `${n} more finding${n === 1 ? ' was' : 's were'} found but not tracked; a full re-review lists them.`

export type Status = 'open' | 'reopened' | 'fixed' | 'removed' | 'ignored'

export interface Finding {
  id: string
  k: number
  severity: Severity
  found: number
  status: Status
  title?: string
  file?: string
  lines?: string
  base?: string
  baseUnknown?: true
  closed?: number
  by?: string
  was?: string
  body?: string
  evidence?: string
  reason?: string
  short?: true
  fix?: RowFix
  opened?: string
}

// `free` is the explanation without the fix sentence, shown only while the block itself renders.
export interface RowFix { code: string; free?: string; carried?: true }

export const SEV_RANK: Record<Severity, number> = { HIGH: 2, MEDIUM: 1, LOW: 0 }
// Older rows stay shown; the newest of a severity are parked first.
export const byRank = (a: Finding, b: Finding): number => SEV_RANK[b.severity] - SEV_RANK[a.severity] || a.k - b.k
export const isOpen = (f: Finding): boolean => f.status === 'open' || f.status === 'reopened'
export const isClosed = (f: Finding): boolean => f.status === 'fixed' || f.status === 'removed'

const FID = 'F[1-9][0-9]{0,5}'
const BODY_MAX = 800
const EVIDENCE_MAX = 160
const REASON_MAX = 120
const NAME_MAX = 40

// U+200B is dropped so a signed Bitbucket body never carries it; Azure adds its defang after cleaning.
export const oneLine = (t: string): string => t.replace(/\u200b/g, '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
// A cut inside a surrogate pair would leave a lone half that renders as a replacement character.
const head = (t: string, n: number): string => (/[\ud800-\udbff]/.test(t[n - 1] ?? '') ? t.slice(0, n - 1) : t.slice(0, n))
const cut = (t: string, max: number): string => (t.length > max ? head(t, max - 1).trimEnd() + '…' : t)

export const cleanName = (n: string): string => cut(oneLine(n).replace(/[*|`[\]()<>_·]/g, ''), NAME_MAX).trim() || 'a developer'
// Azure `@<id>` and Bitbucket `@{id}` notify the person again; a stripped opener can expose another, so repeat to a fixed point.
const noMention = (t: string): string => {
  let prev: string
  do { prev = t; t = t.replace(/@<+([^<>]*)>/g, '@$1').replace(/@\{+([^{}]*)\}/g, '@$1') } while (t !== prev)
  return t.replace(/@[<{]+/g, '@')
}
// A space after `<` breaks the Markdown autolink and automail patterns without a signed U+200B, which Bitbucket might drop.
const noAutolink = (t: string): string => t.replace(/<(?=[a-z][a-z0-9+.-]*:|[^\s<>]*@[^\s<>]*>)/gi, '< ')
// RECORDED_RE reads the quote as [^"]*; the input is capped first to bound the mention and autolink scans.
export const cleanReason = (t: string): string => cut(noAutolink(noMention(head(oneLine(t), REASON_MAX * 4))).replace(/"/g, "'"), REASON_MAX).trim()
// Backslash escapes are the one literal form Python-Markdown, Azure DevOps and CommonMark all accept.
export const reasonMarkdown = (t: string): string => cleanReason(t).replace(/[\\`*_[\]]/g, '\\$&')
export const readReason = (t: string): string => t.replace(/\u200b/g, '').replace(/\\([\\`*_[\]])/g, '$1')
const cleanEvidence = (t: string): string => cut(oneLine(t).replace(/`/g, ''), EVIDENCE_MAX)
// A run of three or more fence characters could open a block in the viewer or hide a later row from the parser.
const cleanBody = (t: string): string => sentenceCut(oneLine(t).replace(/`{3,}|~{3,}/g, '`'), BODY_MAX)
const cleanFile = (f: string): string => oneLine(f).replace(/`/g, "'").replace(/\s·\s/g, ' ')
const rowTitle = (t: string | undefined): string => sanitizeTitle(t ?? TITLELESS).replace(/\s·\s/g, ' ')

const locText = (f: Finding): string => (f.file ? `${cleanFile(f.file)}${f.lines ? `:${f.lines}` : ''}` : '')

export interface RowStyle {
  details: boolean
  // Azure renders inline HTML in model and human text, so its rows defang it; Bitbucket shows raw HTML as text.
  clean: (t: string) => string
}

export const PLAIN_STYLE: RowStyle = { details: true, clean: t => t }
export const defangHtml = (t: string): string => t.replace(/<(?=[A-Za-z/!?])/g, '<\u200b')

function statusText(f: Finding, s: RowStyle): string {
  const n = f.closed ?? f.found
  switch (f.status) {
    case 'fixed': return ` · fixed in review ${n}`
    case 'removed': return ` · code removed in review ${n}`
    case 'ignored': return ` · ignored by ${s.clean(cleanName(f.by ?? ''))} after review ${n}`
    case 'reopened': return f.by ? ` · reopened by ${s.clean(cleanName(f.by))} after review ${n}` : ` · reopened in review ${n}`
    default: return ''
  }
}

const sevTitle = (f: Finding, s: RowStyle): string => `${f.severity} – ${s.clean(rowTitle(f.title))}`

export function openBlock(f: Finding, s: RowStyle): string {
  const where = f.file ? `\`${locText(f)}\` · ` : ''
  const base = f.file && f.opened ? ` · ${f.opened.slice(0, 7)}` : ''
  const was = f.was ? ` · was ${f.was} (ignored)` : ''
  const head = `#### ${f.id} · ${sevTitle(f, s)}\n${where}found in review ${f.found}${base}${statusText(f, s)}${was}`
  const text = s.details && f.body ? s.clean(cleanBody(f.body)) : ''
  return text ? `${head}\n\n  ${text}` : head
}

export function closedRow(f: Finding, s: RowStyle): string {
  const where = f.file ? ` · \`${locText(f)}\`` : ''
  const detail = f.status === 'fixed' && f.evidence ? `: \`${s.clean(cleanEvidence(f.evidence))}\``
    : f.status === 'ignored' && f.reason ? `: "${s.clean(reasonMarkdown(f.reason))}"` : ''
  return `- ${f.id} · ${sevTitle(f, s)}${where} · found in review ${f.found}${statusText(f, s)}${detail}`
}

// A parked row keeps its id and state; only its block is replaced by this line until a slot frees.
export function parkedRow(f: Finding, s: RowStyle): string {
  const where = f.file ? ` · \`${locText(f)}\`` : ''
  const was = f.was ? ` · was ${f.was} (ignored)` : ''
  return `- ${f.id} · ${sevTitle(f, s)}${where} · found in review ${f.found}${statusText(f, s)}${was} · not listed (limit ${OPEN_CAP})`
}

// A gist cut mid-word ("throws a Ty…") reads like a glitch, so it ends at the last whole word.
export function wordCut(s: string, max: number): string {
  if (s.length <= max) return s
  const head = s.slice(0, max - 1)
  const space = head.lastIndexOf(' ')
  return (space > max / 2 ? head.slice(0, space) : head).trimEnd() + '…'
}

// The ladder already shortens explanations, so this only stops a runaway body; it ends on a whole sentence and the ellipsis still says text was dropped.
export function sentenceCut(s: string, max: number): string {
  if (s.length <= max) return s
  // The whitespace must be inside the slice, so a dot inside a token at the cut ("config.ts") is not a sentence end.
  const end = [...s.slice(0, max - 1).matchAll(/[.!?](?=\s)/g)].map(m => m.index! + 1).pop()
  return end !== undefined && end > max / 2 ? `${s.slice(0, end)} …` : wordCut(s, max)
}

export const firstSentence = (t: string, max: number): string => wordCut(/^.*?[.!?](?=\s|$)/.exec(t)?.[0] ?? t, max)

export const SUMMARY_LEAD = '**Summary:** '
export const SUMMARY_MAX = 600
// One line under a fixed bold lead keeps model text from ever starting like a row, a heading or a state line.
export const cleanSummary = (t: string): string => wordCut(oneLine(t).replace(/`{3,}|~{3,}/g, '`'), SUMMARY_MAX)
export const summaryLine = (text: string, s: RowStyle): string => `${SUMMARY_LEAD}${s.clean(text)}`

// The judged text opens with `### Summary`; its body is the only part the compact view shows.
// A bundled review prefixes the merged summary with a count and a label per bundle, which is noise next to the findings.
export function judgedSummary(text: string): string {
  const body = /(?:^|\n)### Summary[ \t]*\r?\n([\s\S]*?)(?=\r?\n### |\s*$)/.exec(text)?.[1] ?? ''
  return body.split(/\r?\n/).filter(l => !/^Large PR reviewed in \d+ bundle\(s\)\.\s*$/.test(l)).map(l => l.replace(/^- \*\*.+?\*\*: /, '')).join('\n').trim()
}

// Only the first line under the header counts, so a body without it (setting off, notice) carries nothing.
export function parseSummaryLine(body: string): string | undefined {
  const lines = body.replace(/\r\n/g, '\n').split('\n').filter(l => l.trim() !== '')
  if (lines[0]?.trimEnd() !== COMPACT_HEADER || !lines[1]?.startsWith(SUMMARY_LEAD)) return undefined
  return lines[1].slice(SUMMARY_LEAD.length).replace(/\u200b/g, '').trim() || undefined
}

// The full text is already in the findings list while a row is open; a note only has to let a returning row say what it was about.
const NOTE_MAX = 160
export const noteLine = (f: Finding, s: RowStyle): string => `- ${f.id}: ${s.clean(firstSentence(cleanBody(f.body ?? ''), NOTE_MAX))}`

const BLOCK_RE = new RegExp(String.raw`^#### (${FID}) · (HIGH|MEDIUM|LOW) – (.+)$`)
const META_RE = new RegExp(String.raw`^(?:\`(.+)\` · )?found in review ([0-9]{1,6})(?: · ([0-9a-f]{7}))?(?: · (?:reopened by (.+?) after review ([0-9]{1,6})|reopened in review ([0-9]{1,6})))?(?: · was (${FID}) \(ignored\))?$`)
const CLOSED_RE = new RegExp(String.raw`^- (${FID}) · (HIGH|MEDIUM|LOW) – (.+?)(?: · \`(.+?)\`)? · found in review ([0-9]{1,6}) · (?:(fixed|code removed) in review ([0-9]{1,6})(?:: \`(.*)\`)?|ignored by (.+?) after review ([0-9]{1,6})(?:: "(.*)")?)$`)
const PARKED_RE = new RegExp(String.raw`^- (${FID}) · (HIGH|MEDIUM|LOW) – (.+?)(?: · \`(.+?)\`)? · found in review ([0-9]{1,6})(?: · (?:reopened by (.+?) after review ([0-9]{1,6})|reopened in review ([0-9]{1,6})))?(?: · was (${FID}) \(ignored\))? · not listed \(limit 20\)$`)
const HIDDEN_RE = /^([0-9]{1,7}) more (?:(?:finding will|findings will) be shown once these are addressed|(?:finding was|findings were) found but not tracked; a full re-review lists them|(?:finding is|findings are) listed below and will be shown once these are addressed|(?:finding will|findings will) be re-reported once these are addressed|findings \([0-9]{1,7} listed below; [0-9]{1,7} will be re-reported once these are addressed\))\.$/
const NOTE_RE = new RegExp(String.raw`^- (${FID}): (.+)$`)
const RETIRED_RE = /^- ([0-9]{1,7}) older (fixed|ignored) findings not listed$/
const PLAIN_LOC_RE = /^(.+?)(?::([0-9]+(?:-[0-9]+)?))?$/
const FENCE_RE = /^(`{3,}|~{3,})/
const ROW_V1_RE = new RegExp(String.raw`^- (${FID}) · \*\*(HIGH|MEDIUM|LOW) – (.+?)\*\*(?: \(\`(.+)\`\))? · found in review ([0-9]{1,6})(?: · (?:(fixed|code removed|reopened) in review ([0-9]{1,6})|(ignored|reopened) by (.+?) after review ([0-9]{1,6})))?(?: · was (${FID}) \(ignored\))?$`)
const COMPACT_HISTORY_RE = /^- Review ([0-9]+) · ([0-9a-f]{7,12}) · (.*)$/

const placed = (id: string, sev: string, title: string, found: string, loc: string | undefined): Finding => {
  const l = loc ? PLAIN_LOC_RE.exec(loc) : null
  return {
    id, k: Number(id.slice(1)), severity: sev as Severity, found: Number(found), status: 'open',
    ...(title === TITLELESS ? {} : { title }),
    ...(l ? { file: l[1], ...(l[2] ? { lines: l[2] } : {}) } : {}),
  }
}

// v1 rows keep their detail on the next line and carry the base in the location.
export function parseCompactRow(line: string, detail?: string): Finding | null {
  const m = ROW_V1_RE.exec(line)
  if (!m) return null
  const loc = m[4] ? LOC_RE.exec(m[4]) : null
  if (m[4] && !loc) return null
  const status: Status = m[6] === 'fixed' ? 'fixed' : m[6] === 'code removed' ? 'removed' : m[6] === 'reopened' || m[8] === 'reopened' ? 'reopened' : m[8] === 'ignored' ? 'ignored' : 'open'
  const closedAt = m[7] ?? m[10]
  const f: Finding = {
    id: m[1], k: Number(m[1].slice(1)), severity: m[2] as Severity, title: m[3], found: Number(m[5]), status,
    ...(loc ? { file: loc[1], ...(loc[2] ? { lines: loc[2] } : {}), base: loc[3] } : {}),
    ...(closedAt ? { closed: Number(closedAt) } : {}),
    ...(m[9] ? { by: m[9] } : {}),
    ...(m[11] ? { was: m[11] } : {}),
  }
  const text = detail?.startsWith('  ') && !detail.startsWith('   ') ? detail.slice(2).trimEnd() : ''
  if (text) {
    if (status === 'fixed') { const e = /^Evidence: `(.*)`$/.exec(text); if (e) f.evidence = e[1] }
    else if (status === 'ignored') { const r = /^Reason: "(.*)"$/.exec(text); if (r) f.reason = readReason(r[1]) }
    else if (status === 'open' || status === 'reopened') f.body = text
  }
  return f
}

export const parseCompactHistory = (body: string): string[] => body.replace(/\r\n/g, '\n').split('\n').filter(l => COMPACT_HISTORY_RE.test(l))

export const COMPLETED_PREFIX = '- Reviews completed before this notice: '
const COMPLETED_RE = /^- Reviews completed before this notice: ([0-9]{1,6})$/

export function parseCompletedLine(body: string): number | undefined {
  for (const l of body.replace(/\r\n/g, '\n').split('\n')) {
    const m = COMPLETED_RE.exec(l)
    if (m) return Number(m[1])
  }
  return undefined
}

export interface LedgerState { ids: number; seen: number; dropped: number }

const LEDGER_RE = /^\*inline-ledger v1 \| ids=([0-9]{1,7})(?: \| seen=([0-9]{1,12}))?(?: \| dropped=([0-9]{1,7}))?(?: \| (.+))?\*$/
const ENTRY_RE = new RegExp(String.raw`^(${FID}) ([orfxi]) ([HML]) ([0-9]{1,6})(?:-([0-9]{1,6}))?(?: (.+?)(?::([0-9]+(?:-[0-9]+)?))?(?:@([0-9a-f]{12}))?)?$`)
const SHORT_RE = new RegExp(String.raw`^(${FID}) ([orfxi])$`)
const LETTER_SEV: Record<string, Severity> = { H: 'HIGH', M: 'MEDIUM', L: 'LOW' }
const LETTER_ST: Record<string, Status> = { o: 'open', r: 'reopened', f: 'fixed', x: 'removed', i: 'ignored' }

export function parseEntry(text: string): Finding | null {
  const s = SHORT_RE.exec(text)
  if (s) return { id: s[1], k: Number(s[1].slice(1)), severity: 'LOW', found: 0, status: LETTER_ST[s[2]], short: true }
  const m = ENTRY_RE.exec(text)
  if (!m) return null
  const status = LETTER_ST[m[2]]
  return {
    id: m[1], k: Number(m[1].slice(1)), severity: LETTER_SEV[m[3]], found: Number(m[4]), status,
    ...(m[5] ? { closed: Number(m[5]) } : {}),
    ...(m[6] ? { file: m[6], ...(m[7] ? { lines: m[7] } : {}), ...(m[8] ? { base: m[8] } : {}) } : {}),
  }
}

export interface ParsedCompact {
  findings: Finding[]
  ledger: LedgerState
  n: number | null
  version: 1 | 2 | null
  commits: string[]
  defaultBase?: string
  retired: { fixed: number; ignored: number }
  dupIds: string[]
  parked: string[]
  hidden: number
  state?: StateV2
}

// The v1 and v2 row shapes never collide, so one pass reads both.
export function parseCompactBody(body: string): ParsedCompact {
  // Our fix blocks are cut out first and paired back to their rows by position.
  const fixSplit = splitSuggestedFixes(body)
  const rawLines = fixSplit.text.replace(/\r\n/g, '\n').split('\n')
  const lines = rawLines.map(l => l.replace(/\u200b/g, ''))
  const starts: number[] = []
  let at = 0
  for (const l of rawLines) { starts.push(at); at += l.length + 1 }
  const blockEnds: Array<{ f: Finding; end: number }> = []
  const found: Finding[] = []
  const ledger: LedgerState = { ids: 0, seen: 0, dropped: 0 }
  const retired = { fixed: 0, ignored: 0 }
  const parked = new Set<string>()
  let hidden = 0
  const notes = new Map<string, string>()
  let fence: RegExp | null = null
  let inNotes = false
  lines.forEach((line, i) => {
    // Fenced text that is not one of our exact fix blocks is never a row, whatever it contains.
    if (fence) {
      if (fence.test(line)) fence = null
      return
    }
    const opened = FENCE_RE.exec(line)?.[1]
    if (opened) { fence = new RegExp(`^\\${opened[0]}{${opened.length},}\\s*$`); inNotes = false; return }
    const t = line.trimEnd()
    if (t === NOTES_HEADING) { inNotes = true; return }
    if (inNotes) {
      const nm = NOTE_RE.exec(t)
      if (nm) { notes.set(nm[1], nm[2]); return }
      if (t !== '') inNotes = false
    }
    const block = BLOCK_RE.exec(t)
    const meta = block ? META_RE.exec(lines[i + 1]?.trimEnd() ?? '') : null
    if (block && meta) {
      const f = placed(block[1], block[2], block[3], meta[2], meta[1])
      if (meta[4] !== undefined || meta[5] !== undefined || meta[6] !== undefined) {
        f.status = 'reopened'
        f.closed = Number(meta[5] ?? meta[6])
        if (meta[4]) f.by = meta[4]
      }
      if (meta[7]) f.was = meta[7]
      const nextAt = [i + 2, i + 3].find(k => lines[k] !== undefined && lines[k] !== '')
      const next = nextAt === undefined ? undefined : lines[nextAt]
      const text = next?.startsWith('  ') && !next.startsWith('   ') ? next.slice(2).trimEnd() : ''
      if (text) f.body = text
      const last = text ? nextAt! : i + 1
      blockEnds.push({ f, end: starts[last] + rawLines[last].length })
      found.push(f)
      return
    }
    const c = CLOSED_RE.exec(t)
    if (c) {
      const f = placed(c[1], c[2], c[3], c[5], c[4])
      if (c[6]) { f.status = c[6] === 'fixed' ? 'fixed' : 'removed'; f.closed = Number(c[7]); if (c[8]) f.evidence = c[8] }
      else { f.status = 'ignored'; f.by = c[9]; f.closed = Number(c[10]); if (c[11]) f.reason = readReason(c[11]) }
      found.push(f)
      return
    }
    const pk = PARKED_RE.exec(t)
    if (pk) {
      const f = placed(pk[1], pk[2], pk[3], pk[5], pk[4])
      if (pk[6] !== undefined || pk[7] !== undefined || pk[8] !== undefined) {
        f.status = 'reopened'
        f.closed = Number(pk[7] ?? pk[8])
        if (pk[6]) f.by = pk[6]
      }
      if (pk[9]) f.was = pk[9]
      parked.add(f.id)
      found.push(f)
      return
    }
    const h = HIDDEN_RE.exec(t)
    if (h) { hidden = Number(h[1]); return }
    const r = RETIRED_RE.exec(t)
    if (r) { retired[r[2] as 'fixed' | 'ignored'] = Number(r[1]); return }
    const row = parseCompactRow(t, lines[i + 1])
    if (row) { found.push(row); return }
    const l = LEDGER_RE.exec(t)
    if (!l) return
    ledger.ids = Number(l[1])
    ledger.seen = l[2] ? Number(l[2]) : 0
    ledger.dropped = l[3] ? Number(l[3]) : 0
    for (const e of (l[4] ?? '').split(' · ')) {
      const entry = e ? parseEntry(e) : null
      if (entry) found.push(entry)
    }
  })
  for (const b of fixSplit.blocks) {
    const owner = blockEnds.find(e => e.end === b.at)
    if (owner && !owner.f.fix) owner.f.fix = { code: b.code, carried: true }
  }
  const seen = new Set<string>()
  const dupIds: string[] = []
  const unique = found.filter(f => { if (seen.has(f.id)) { dupIds.push(f.id); return false } seen.add(f.id); return true })
  for (const f of unique) {
    const text = notes.get(f.id)
    if (text && (!isOpen(f) || parked.has(f.id))) f.body = text
  }
  const split = splitAnyState(body)
  const v2 = split?.version === 2 ? split.state : undefined
  const dflt = v2 ? (v2.b ?? v2.c[v2.c.length - 1]) : undefined
  if (v2) {
    const opened = new Map((v2.o ?? []).flatMap(g => g.ids.map(id => [id, g.commit] as const)))
    for (const f of unique) { const c = opened.get(f.id); if (c) f.opened = c }
    const x = new Map(v2.x.flatMap(g => g.ids.map(id => [id, g.base] as const)))
    const u = new Set(v2.u)
    ledger.ids = v2.i
    ledger.seen = v2.s
    for (const f of unique) {
      if (!f.file) continue
      const base = u.has(f.id) ? undefined : (x.get(f.id) ?? dflt)
      if (base) f.base = base
      else f.baseUnknown = true
    }
  }
  const history = lines.map(l => /^- Review ([0-9]+) · /.exec(l)).filter((m): m is RegExpExecArray => !!m).map(m => Number(m[1]))
  const ids = Math.max(ledger.ids, ...unique.map(f => f.k))
  return {
    findings: unique.sort((a, b) => a.k - b.k), ledger: { ...ledger, ids },
    n: split?.state.n ?? (history.length ? Math.max(...history) : null),
    version: split ? split.version : null, commits: v2 ? v2.c : [], ...(dflt ? { defaultBase: dflt } : {}), retired, dupIds, parked: unique.filter(f => parked.has(f.id)).map(f => f.id), hidden, ...(v2 ? { state: v2 } : {}),
  }
}

// A summary that verifies but contradicts itself must not drive dedup, deltas or row bases.
export function validateV2(p: ParsedCompact): string | null {
  const st = p.state
  if (!st) return null
  if (p.dupIds.length > 0) return 'duplicate_id'
  if (new Set(st.c).size !== st.c.length) return 'duplicate_commit'
  const known = new Set(p.findings.map(f => f.id))
  const placedIds = [...st.x.flatMap(g => g.ids), ...st.u]
  if (placedIds.some(id => !known.has(id))) return 'unknown_id'
  if (new Set(placedIds).size !== placedIds.length) return 'conflicting_base'
  const bases = st.x.map(g => g.base)
  if (new Set(bases).size !== bases.length) return 'conflicting_base'
  const dflt = st.b ?? st.c[st.c.length - 1]
  if (dflt && bases.includes(dflt)) return 'conflicting_base'
  const openedIds = (st.o ?? []).flatMap(g => g.ids)
  if (openedIds.some(id => !known.has(id))) return 'unknown_id'
  if (new Set(openedIds).size !== openedIds.length) return 'conflicting_opened'
  if (new Set((st.o ?? []).map(g => g.commit)).size !== (st.o ?? []).length) return 'conflicting_opened'
  if (st.i < Math.max(0, ...p.findings.map(f => f.k))) return 'ids_behind'
  if (p.findings.some(f => f.baseUnknown && !st.u.includes(f.id))) return 'unresolvable_base'
  return null
}

export interface RecordedDecision { id: string; action: 'ignored' | 'reopened'; by: string; commentId: string; quote: string }

const RECORDED_RE = new RegExp(String.raw`^\*Recorded: (${FID}) · .* · (ignored|reopened) by (.+?) · comment ([0-9]{1,12}) · "([^"]*)"\*$`)

export function recordedLine(f: Pick<Finding, 'id' | 'title' | 'file' | 'lines'>, d: Omit<RecordedDecision, 'id'>): string {
  const where = f.file ? ` (\`${locText(f as Finding)}\`)` : ''
  return `*Recorded: ${f.id} · ${sanitizeTitle(f.title ?? '').replace(/\s·\s/g, ' ')}${where} · ${d.action} by ${cleanName(d.by)} · comment ${d.commentId} · "${defangHtml(reasonMarkdown(d.quote))}"*`
}

// Only the contiguous block above the answer marker counts, so a Recorded-looking line inside the model's text is never read.
export function parseRecorded(answerBody: string): RecordedDecision[] {
  const lines = answerBody.replace(/\r\n?/g, '\n').trimEnd().split('\n')
  lines.pop()
  const out: RecordedDecision[] = []
  for (let i = lines.length - 1; i >= 0; i--) {
    const t = lines[i].trimEnd()
    if (t === '') continue
    const m = RECORDED_RE.exec(t)
    if (!m) break
    out.unshift({ id: m[1], action: m[2] as 'ignored' | 'reopened', by: m[3], commentId: m[4], quote: readReason(m[5]) })
  }
  return out
}

export const stripRecordedLines = (text: string): string =>
  text.replace(/\r\n?/g, '\n').split('\n').filter(l => {
    const t = l.trim().replace(/^[>*_\s]+/, '')
    return !/^recorded:/i.test(t) && !/^inline-ledger/i.test(t) && !/^(?:\[\/\/\]: # \()?inline-state v/i.test(t)
  }).join('\n')
