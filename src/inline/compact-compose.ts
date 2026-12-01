import { CONTENT_FILTER_MARKER, CONTENT_FILTER_NOTICE_TEXT, PARTIAL_FILTER_LINE } from '../review/content-filter.js'
import { COMMENT_BUDGET } from '../review/suggested-fix.js'
import { buildStateLine } from './markers.js'
import { COMPACT_HEADER, DISCLAIMER, HELP_LINE, compactRow, isClosed, isOpen, ledgerEntry, ledgerLine, type Finding, type LedgerState } from './compact-rows.js'
import { MAX_HISTORY, capHistory, historyLine } from './rows.js'
import { withState } from './state.js'
import type { Severity, SummaryState } from './types.js'

const MIN_HISTORY = 5
const SEV_RANK: Record<Severity, number> = { HIGH: 2, MEDIUM: 1, LOW: 0 }

export interface CompactInput {
  findings: readonly Finding[]
  newIds: ReadonlySet<string>
  ledger: LedgerState
  history: readonly string[]
  historyText: string
  head12: string
  state: SummaryState
  agentId: string
  notice?: boolean
  declined?: boolean
  refresh?: boolean
  help?: boolean
}

export interface CompactComposed { body: string; collapsed: number; ledgerEntries: number; dropped: number; ledgerFull: boolean; shown: readonly Finding[]; unlisted: number }

interface Layout { details: boolean; history: number; collapse: number; short: number; unlist: number }

const byK = (a: Finding, b: Finding): number => a.k - b.k

// Cheapest information goes first: old fixed rows, then open LOW up to open HIGH.
function collapseOrder(all: readonly Finding[]): Finding[] {
  const closed = all.filter(isClosed).sort(byK)
  const open = all.filter(isOpen)
  const of = (s: Severity) => open.filter(f => f.severity === s).sort(byK)
  return [...closed, ...of('LOW'), ...of('MEDIUM'), ...all.filter(f => f.status === 'ignored').sort(byK), ...of('HIGH')]
}

export function composeCompact(input: CompactInput): CompactComposed {
  const history = capHistory(input.refresh ? input.history : [...input.history, historyLine(input.state.n, input.head12, input.historyText)])
  const stateLen = buildStateLine(input.state.n, input.state.commits, '0'.repeat(16)).length
  const limit = COMMENT_BUDGET - 2 - stateLen
  const newest = [...input.findings].filter(f => input.newIds.has(f.id)).sort((a, b) => b.k - a.k)

  const render = (l: Layout): CompactComposed => {
    const dropNew = new Set(newest.slice(0, l.unlist).map(f => f.id))
    const kept = input.findings.filter(f => !dropNew.has(f.id))
    const order = collapseOrder(kept)
    // An entry without a title cannot be drawn as a row, so it always stays in the ledger.
    const collapsed = new Set([...order.slice(0, l.collapse), ...kept.filter(f => f.title === undefined || f.short)].map(f => f.id))
    const closedOldest = kept.filter(f => collapsed.has(f.id) && !f.short && (isClosed(f) || f.status === 'ignored')).sort((a, b) => Number(isClosed(b)) - Number(isClosed(a)) || a.k - b.k)
    const shorted = new Set([...closedOldest.slice(0, l.short), ...kept.filter(f => f.short)].map(f => f.id))
    const head = kept.filter(f => !collapsed.has(f.id))
    const entries = kept.filter(f => collapsed.has(f.id)).sort(byK).map(f => ledgerEntry(shorted.has(f.id) ? { ...f, short: true } : f, input.head12))
    // Entries already short in the ledger were counted by the run that shortened them.
    const dropped = input.ledger.dropped + Math.min(l.short, closedOldest.length)

    const hidden = kept.filter(f => collapsed.has(f.id))
    const openRows = head.filter(isOpen).sort((a, b) => SEV_RANK[b.severity] - SEV_RANK[a.severity] || a.k - b.k)
    const bySeverity = (list: readonly Finding[]): string[] =>
      (['HIGH', 'MEDIUM', 'LOW'] as const).map(s => [s, list.filter(f => f.severity === s).length] as const).filter(([, n]) => n).map(([s, n]) => `- ${n} more ${s} findings without details, listed in the ledger line`)
    const counted = (list: readonly Finding[], what: string): string[] => (list.length ? [`- ${list.length} ${what} findings without details, listed in the ledger line`] : [])
    const rows = (list: readonly Finding[]): string[] => list.map(f => compactRow(f, l.details))
    const sections: string[] = []
    const openHidden = hidden.filter(isOpen)
    const findingLines = [...rows(openRows), ...bySeverity(openHidden)]
    const anyFindings = kept.length > 0
    if (anyFindings) {
      sections.push(`**Findings**\n\n${findingLines.length ? findingLines.join('\n') : 'No open findings.'}`)
      const fixed = [...rows(head.filter(isClosed).sort(byK)), ...counted(hidden.filter(isClosed), 'fixed')]
      if (fixed.length) sections.push(`**Fixed**\n\n${fixed.join('\n')}`)
      const ignored = [...rows(head.filter(f => f.status === 'ignored').sort(byK)), ...counted(hidden.filter(f => f.status === 'ignored'), 'ignored')]
      if (ignored.length) sections.push(`**Ignored by developers**\n\n${ignored.join('\n')}`)
    } else if (!input.notice) sections.push('No findings.')
    if (l.unlist > 0) sections.push(`${l.unlist} more new finding${l.unlist === 1 ? '' : 's'} could not be listed because this comment is full.`)
    if (input.declined) sections.push(PARTIAL_FILTER_LINE)

    const maxK = Math.max(input.ledger.ids, ...kept.map(f => f.k))
    const lines = [
      COMPACT_HEADER,
      input.notice ? CONTENT_FILTER_MARKER : '',
      input.notice ? CONTENT_FILTER_NOTICE_TEXT : '',
      anyFindings && input.help !== false ? HELP_LINE : '',
      ...sections,
      `### Review History\n${history.slice(-l.history).join('\n')}`,
      DISCLAIMER,
      ledgerLine(entries, { ids: maxK, seen: input.ledger.seen, dropped }),
    ].filter(Boolean)
    return { body: lines.join('\n\n'), collapsed: hidden.length, ledgerEntries: entries.length, dropped, ledgerFull: l.unlist > 0, shown: head, unlisted: l.unlist }
  }

  const fits = (c: CompactComposed): boolean => c.body.length <= limit
  let layout: Layout = { details: true, history: MAX_HISTORY, collapse: 0, short: 0, unlist: 0 }
  let out = render(layout)
  const widen = (key: 'collapse' | 'short' | 'unlist', max: number): boolean => {
    let lo = 0
    let hi = max
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (fits(render({ ...layout, [key]: mid }))) hi = mid
      else lo = mid + 1
    }
    layout = { ...layout, [key]: lo }
    out = render(layout)
    return fits(out)
  }
  if (!fits(out)) {
    layout = { ...layout, details: false }
    out = render(layout)
  }
  if (!fits(out)) {
    layout = { ...layout, history: MIN_HISTORY }
    out = render(layout)
  }
  if (!fits(out)) {
    const all = input.findings.length
    layout = { ...layout, collapse: all }
    if (!widen('collapse', all)) {
      const closed = input.findings.filter(f => isClosed(f) || f.status === 'ignored').length
      layout = { ...layout, collapse: all }
      if (!widen('short', closed)) widen('unlist', newest.length)
    }
  }
  return { ...out, body: withState(out.body, input.state, input.agentId) }
}
