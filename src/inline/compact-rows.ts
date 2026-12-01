import { sanitizeTitle, LOC_RE } from './rows.js'
import { splitState } from './state.js'
import type { Severity } from './types.js'

export const COMPACT_HEADER = '### Review findings'
export const HELP_LINE = '*Mention this bot in a reply to ask about a finding or to say you will not change it.*'
export const DISCLAIMER = '*"This verdict is opinionated and must be validated by a human reviewer."*'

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
  closed?: number
  by?: string
  was?: string
  body?: string
  evidence?: string
  reason?: string
  short?: true
}

export const isOpen = (f: Finding): boolean => f.status === 'open' || f.status === 'reopened'
export const isClosed = (f: Finding): boolean => f.status === 'fixed' || f.status === 'removed'

const FID = 'F[1-9][0-9]{0,5}'
const BODY_MAX = 400
const EVIDENCE_MAX = 160
const REASON_MAX = 120
const NAME_MAX = 40

const oneLine = (t: string): string => t.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
const cut = (t: string, max: number): string => (t.length > max ? t.slice(0, max - 1).trimEnd() + '…' : t)

export const cleanName = (n: string): string => cut(oneLine(n).replace(/[*|`[\]()<>_·]/g, ''), NAME_MAX).trim() || 'a developer'
export const cleanReason = (t: string): string => cut(oneLine(t).replace(/[`*_[\]<>|"]/g, ''), REASON_MAX).trim()
const cleanEvidence = (t: string): string => cut(oneLine(t).replace(/`/g, ''), EVIDENCE_MAX)
const cleanBody = (t: string): string => cut(oneLine(t), BODY_MAX)
const cleanFile = (f: string): string => oneLine(f).replace(/`/g, "'").replace(/\s·\s/g, ' ')

const SEV_LETTER: Record<Severity, string> = { HIGH: 'H', MEDIUM: 'M', LOW: 'L' }
const LETTER_SEV: Record<string, Severity> = { H: 'HIGH', M: 'MEDIUM', L: 'LOW' }
const ST_LETTER: Record<Status, string> = { open: 'o', reopened: 'r', fixed: 'f', removed: 'x', ignored: 'i' }
const LETTER_ST: Record<string, Status> = { o: 'open', r: 'reopened', f: 'fixed', x: 'removed', i: 'ignored' }

const locText = (f: Finding): string => (f.file ? `${cleanFile(f.file)}${f.lines ? `:${f.lines}` : ''}` : '')

function statusText(f: Finding): string {
  const n = f.closed ?? f.found
  switch (f.status) {
    case 'fixed': return ` · fixed in review ${n}`
    case 'removed': return ` · code removed in review ${n}`
    case 'ignored': return ` · ignored by ${cleanName(f.by ?? '')} after review ${n}`
    case 'reopened': return f.by ? ` · reopened by ${cleanName(f.by)} after review ${n}` : ` · reopened in review ${n}`
    default: return ''
  }
}

export function detailOf(f: Finding): string {
  if (isOpen(f)) return f.body ? cleanBody(f.body) : ''
  if (f.status === 'fixed') return f.evidence ? `Evidence: \`${cleanEvidence(f.evidence)}\`` : ''
  if (f.status === 'ignored') return f.reason ? `Reason: "${cleanReason(f.reason)}"` : ''
  return ''
}

export function compactRow(f: Finding, details = true): string {
  const where = f.file ? ` (\`${locText(f)}@${f.base}\`)` : ''
  const was = f.was ? ` · was ${f.was} (ignored)` : ''
  const head = `- ${f.id} · **${f.severity} – ${sanitizeTitle(f.title ?? '')}**${where} · found in review ${f.found}${statusText(f)}${was}`
  const detail = details ? detailOf(f) : ''
  return detail ? `${head}\n  ${detail}` : head
}

const ROW_RE = new RegExp(String.raw`^- (${FID}) · \*\*(HIGH|MEDIUM|LOW) – (.+?)\*\*(?: \(\`(.+)\`\))? · found in review ([0-9]{1,6})(?: · (?:(fixed|code removed|reopened) in review ([0-9]{1,6})|(ignored|reopened) by (.+?) after review ([0-9]{1,6})))?(?: · was (${FID}) \(ignored\))?$`)

export function parseCompactRow(line: string, detail?: string): Finding | null {
  const m = ROW_RE.exec(line)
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
    else if (status === 'ignored') { const r = /^Reason: "(.*)"$/.exec(text); if (r) f.reason = r[1] }
    else if (status === 'open' || status === 'reopened') f.body = text
  }
  return f
}

export interface LedgerState { ids: number; seen: number; dropped: number }

const LEDGER_RE = /^\*inline-ledger v1 \| ids=([0-9]{1,7})(?: \| seen=([0-9]{1,12}))?(?: \| dropped=([0-9]{1,7}))?(?: \| (.+))?\*$/
const ENTRY_RE = new RegExp(String.raw`^(${FID}) ([orfxi]) ([HML]) ([0-9]{1,6})(?:-([0-9]{1,6}))?(?: (.+?)(?::([0-9]+(?:-[0-9]+)?))?(?:@([0-9a-f]{12}))?)?$`)
const SHORT_RE = new RegExp(String.raw`^(${FID}) ([orfxi])$`)

export function ledgerEntry(f: Finding, head12: string): string {
  if (f.short) return `${f.id} ${ST_LETTER[f.status]}`
  const span = f.closed !== undefined && f.status !== 'open' ? `${f.found}-${f.closed}` : String(f.found)
  const file = f.file ? ` ${cleanFile(f.file)}${f.lines ? `:${f.lines}` : ''}${f.base && f.base !== head12 ? `@${f.base}` : ''}` : ''
  return `${f.id} ${ST_LETTER[f.status]} ${SEV_LETTER[f.severity]} ${span}${file}`
}

export const ledgerLine = (entries: readonly string[], s: LedgerState): string =>
  `*inline-ledger v1 | ids=${s.ids}${s.seen > 0 ? ` | seen=${s.seen}` : ''}${s.dropped > 0 ? ` | dropped=${s.dropped}` : ''}${entries.length ? ` | ${entries.join(' · ')}` : ''}*`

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

export interface ParsedCompact { findings: Finding[]; ledger: LedgerState; n: number | null }

// Rows and the ledger carry all state; a missing ledger line reads as an empty one so a summary without findings still parses.
export function parseCompactBody(body: string): ParsedCompact {
  const lines = body.replace(/\r\n/g, '\n').split('\n')
  const findings: Finding[] = []
  const ledger: LedgerState = { ids: 0, seen: 0, dropped: 0 }
  lines.forEach((line, i) => {
    const row = parseCompactRow(line, lines[i + 1])
    if (row) { findings.push(row); return }
    const l = LEDGER_RE.exec(line.trimEnd())
    if (!l) return
    ledger.ids = Number(l[1])
    ledger.seen = l[2] ? Number(l[2]) : 0
    ledger.dropped = l[3] ? Number(l[3]) : 0
    for (const e of (l[4] ?? '').split(' · ')) {
      const entry = e ? parseEntry(e) : null
      if (entry) findings.push(entry)
    }
  })
  const seen = new Set<string>()
  const unique = findings.filter(f => !seen.has(f.id) && !!seen.add(f.id))
  const split = splitState(body)
  const history = lines.map(l => /^- Review ([0-9]+) · /.exec(l)).filter((m): m is RegExpExecArray => !!m).map(m => Number(m[1]))
  const ids = Math.max(ledger.ids, ...unique.map(f => f.k))
  return { findings: unique.sort((a, b) => a.k - b.k), ledger: { ...ledger, ids }, n: split?.state.n ?? (history.length ? Math.max(...history) : null) }
}

export interface RecordedDecision { id: string; action: 'ignored' | 'reopened'; by: string; commentId: string; quote: string }

const RECORDED_RE = new RegExp(String.raw`^\*Recorded: (${FID}) · .* · (ignored|reopened) by (.+?) · comment ([0-9]{1,12}) · "([^"]*)"\*$`)

export function recordedLine(f: Pick<Finding, 'id' | 'title' | 'file' | 'lines'>, d: Omit<RecordedDecision, 'id'>): string {
  const where = f.file ? ` (\`${locText(f as Finding)}\`)` : ''
  return `*Recorded: ${f.id} · ${sanitizeTitle(f.title ?? '').replace(/\s·\s/g, ' ')}${where} · ${d.action} by ${cleanName(d.by)} · comment ${d.commentId} · "${cleanReason(d.quote)}"*`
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
    out.unshift({ id: m[1], action: m[2] as 'ignored' | 'reopened', by: m[3], commentId: m[4], quote: m[5] })
  }
  return out
}

export const stripRecordedLines = (text: string): string =>
  text.replace(/\r\n?/g, '\n').split('\n').filter(l => { const t = l.trim().replace(/^[>*_\s]+/, ''); return !/^recorded:/i.test(t) && !/^inline-ledger/i.test(t) }).join('\n')

