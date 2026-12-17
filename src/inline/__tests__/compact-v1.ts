import { cleanName, isOpen, type Finding } from '../compact-rows.js'
import { sanitizeTitle } from '../rows.js'
import { withState } from '../state.js'
import type { SummaryState } from '../types.js'

// The v1 compact writer, kept only to build the summaries v0.0.68 and earlier produced.
const SEV_LETTER = { HIGH: 'H', MEDIUM: 'M', LOW: 'L' } as const
const ST_LETTER = { open: 'o', reopened: 'r', fixed: 'f', removed: 'x', ignored: 'i' } as const

const oneLine = (t: string): string => t.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
const cut = (t: string, max: number): string => (t.length > max ? t.slice(0, max - 1).trimEnd() + '…' : t)
// What v0.0.68 and earlier posted; the live cleanReason no longer strips these characters.
const legacyReason = (t: string): string => cut(oneLine(t).replace(/[`*_[\]<>|"]/g, ''), 120).trim()
const cleanFile = (f: string): string => oneLine(f).replace(/`/g, "'").replace(/\s·\s/g, ' ')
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
  if (isOpen(f)) return f.body ? cut(oneLine(f.body), 400) : ''
  if (f.status === 'fixed') return f.evidence ? `Evidence: \`${cut(oneLine(f.evidence).replace(/`/g, ''), 160)}\`` : ''
  if (f.status === 'ignored') return f.reason ? `Reason: "${legacyReason(f.reason)}"` : ''
  return ''
}

export function compactRow(f: Finding, details = true): string {
  const where = f.file ? ` (\`${locText(f)}@${f.base}\`)` : ''
  const was = f.was ? ` · was ${f.was} (ignored)` : ''
  const head = `- ${f.id} · **${f.severity} – ${sanitizeTitle(f.title ?? '')}**${where} · found in review ${f.found}${statusText(f)}${was}`
  const detail = details ? detailOf(f) : ''
  return detail ? `${head}\n  ${detail}` : head
}

export function ledgerEntry(f: Finding, head12: string): string {
  if (f.short) return `${f.id} ${ST_LETTER[f.status]}`
  const span = f.closed !== undefined && f.status !== 'open' ? `${f.found}-${f.closed}` : String(f.found)
  const file = f.file ? ` ${cleanFile(f.file)}${f.lines ? `:${f.lines}` : ''}${f.base && f.base !== head12 ? `@${f.base}` : ''}` : ''
  return `${f.id} ${ST_LETTER[f.status]} ${SEV_LETTER[f.severity]} ${span}${file}`
}

export const ledgerLine = (entries: readonly string[], s: { ids: number; seen: number; dropped: number }): string =>
  `*inline-ledger v1 | ids=${s.ids}${s.seen > 0 ? ` | seen=${s.seen}` : ''}${s.dropped > 0 ? ` | dropped=${s.dropped}` : ''}${entries.length ? ` | ${entries.join(' · ')}` : ''}*`

export function v1Summary(rows: readonly Finding[], state: SummaryState, agentId: string, o: { ids?: number; seen?: number; help?: string; history?: readonly string[]; entries?: readonly string[] } = {}): string {
  const lines = [
    '### Review findings',
    ...(o.help ? [o.help] : []),
    `**Findings**\n\n${rows.filter(isOpen).map(f => compactRow(f)).join('\n') || 'No open findings in this review. A human review is still required.'}`,
    ...(rows.some(f => f.status === 'fixed' || f.status === 'removed') ? [`**Fixed**\n\n${rows.filter(f => f.status === 'fixed' || f.status === 'removed').map(f => compactRow(f)).join('\n')}`] : []),
    ...(rows.some(f => f.status === 'ignored') ? [`**Ignored by developers**\n\n${rows.filter(f => f.status === 'ignored').map(f => compactRow(f)).join('\n')}`] : []),
    `### Review History\n${(o.history ?? [`- Review ${state.n} · ${state.commits[state.commits.length - 1] ?? 'a1b2c3d4e5f6'} · ${rows.length} new`]).join('\n')}`,
    ledgerLine(o.entries ?? [], { ids: o.ids ?? Math.max(0, ...rows.map(f => f.k)), seen: o.seen ?? 0, dropped: 0 }),
  ]
  return withState(lines.join('\n\n'), state, agentId)
}
