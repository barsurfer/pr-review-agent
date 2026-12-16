import { CONTENT_FILTER_MARKER, CONTENT_FILTER_NOTICE_TEXT, PARTIAL_FILTER_LINE } from '../review/content-filter.js'
import { COMMENT_BUDGET, MAX_FENCE, blocksStandAlone, fenceFor, hasUnclosedFence, renderFixBlock } from '../review/suggested-fix.js'
import type { SummaryFooter } from '../vcs/adapter.js'
import { COMPACT_HEADER, COMPLETED_PREFIX, DISCLAIMER, NOTES_HEADING, OPEN_CAP, PARKED_HEADING, untrackedLine, byRank, closedRow, defangHtml, firstSentence, helpLine, summaryLine, cleanSummary, hiddenLine, historyWithCounts, isClosed, isOpen, noteLine, openBlock, parkedRow, type Finding, type HelpMode, type LedgerState, type RowStyle } from './compact-rows.js'
import { lastNonEmptyLine } from './markers.js'
import { MAX_HISTORY, capHistory, historyLine } from './rows.js'
import { canonical, withStateV2, type StateFields } from './state.js'
import type { Severity, SummaryState } from './types.js'

const MIN_HISTORY = 5
const MAX_STATE_COMMITS = 3
const MAX_IDS = 9_999_999
const MAX_N = 999_999
const STATE_BUDGET = 800
// A forced re-sign can pin the removed head as `b=`, so every body leaves room for it.
const RESIGN_SLACK = 64
const BODY_BUDGET = COMMENT_BUDGET - RESIGN_SLACK
const SHORT_EXPLANATION = 160
const NO_OPEN = 'No open findings in this review. A human review is still required.'

export type FooterForm = SummaryFooter
export const DEFAULT_FOOTER: FooterForm = { history: 'plain', state: 'visible' }

// Record step numbers: 1-11 follow the spec ladder, 12-14 are T1-T3, 15-16 and 18 are the state budget, 17 is the counts-only last resort.
export const STEP = { history: 1, notesFixed: 2, notesIgnored: 3, retireFixed: 4, fixLow: 5, fixMedium: 6, shortLow: 7, shortMedium: 8, retireIgnored: 9, notesParked: 10, fixHigh: 11, parkMore: 12, dropParkedNotes: 13, retireParked: 14, stateRetire: 15, stateToU: 16, minimal: 17, stateOpened: 18, summary: 19 } as const

export interface CompactInput {
  findings: readonly Finding[]
  ledger: LedgerState
  history: readonly string[]
  historyText: string
  head12: string
  baseDefault?: string
  retired?: { fixed: number; ignored: number }
  untracked?: number
  state: SummaryState
  agentId: string
  notice?: boolean
  declined?: boolean
  refresh?: boolean
  help?: HelpMode | false
  footer?: FooterForm
  fixes?: boolean
  summary?: string
  events?: true
  completed?: number
}

export interface FixStats { rendered: number; fresh: number; carried: number; trimmed: number; skipped?: 'unbalanced' | 'fence' }

export interface CompactComposed {
  body: string
  collapsed: number
  retired: { fixed: number; ignored: number }
  cap: { limit: number; shown: number; parked: string[]; untracked: number }
  trim: { steps: number[]; retired: string[] }
  fixes?: FixStats
  summary?: true
  event?: { n: number; c7: string; parts: string }
}

interface Layout {
  summary: 0 | 1 | 2
  history: number
  notesFixed: number
  notesIgnored: number
  retireFixed: number
  fixLow: number
  fixMedium: number
  fixHigh: number
  shortLow: number
  shortMedium: number
  retireIgnored: number
  notesParked: number
  parkMore: number
  dropParkedNotes: boolean
  retireParked: number
  openToU: boolean
  openedLevel: 0 | 1 | 2
  minimal: boolean
}

type Counted = Exclude<keyof Layout, 'summary' | 'history' | 'dropParkedNotes' | 'openToU' | 'openedLevel' | 'minimal'>

interface Rendered extends CompactComposed { stateLen: number; above: string; plain: string; drawn: Finding[]; fenceTooLong: boolean }

const severityCounts = (open: readonly Finding[]): string => {
  const n = (s: Severity): number => open.filter(f => f.severity === s).length
  return `Open findings: ${n('HIGH')} high, ${n('MEDIUM')} medium, ${n('LOW')} low.`
}
const byK = (a: Finding, b: Finding): number => a.k - b.k
const withFix = (rows: readonly Finding[], severity: Severity): Finding[] => rows.filter(f => f.fix && f.severity === severity)
const byId = (a: string, b: string): number => Number(a.slice(1)) - Number(b.slice(1))

const covers = (printed: readonly string[], n: number): boolean => {
  const seen = new Set(printed.map(l => /^- Review ([0-9]+) · /.exec(l)?.[1]).filter(Boolean).map(Number))
  for (let k = 1; k < n; k++) if (!seen.has(k)) return false
  return true
}

// A row whose text was never recorded cannot be drawn as a closed row, so it only keeps its number.
const drawable = (f: Finding): boolean => isOpen(f) || (f.title !== undefined && !f.short)

function stateFields(rows: readonly Finding[], input: CompactInput, maxK: number, openToU: boolean, openedLevel: 0 | 1 | 2): StateFields {
  const c = input.state.commits.slice(-MAX_STATE_COMMITS)
  const last = c[c.length - 1]
  const b = input.baseDefault && input.baseDefault !== last ? input.baseDefault : undefined
  const eff = b ?? last
  const groups = new Map<string, string[]>()
  const u: string[] = []
  for (const f of rows.filter(r => r.file)) {
    if (f.baseUnknown || !f.base) u.push(f.id)
    else if (f.base !== eff) {
      if (openToU && isOpen(f)) u.push(f.id)
      else groups.set(f.base, [...(groups.get(f.base) ?? []), f.id])
    }
  }
  // Level 1 keeps the opening commit of open rows only, level 2 none; it is display-only, so it goes before any row.
  const opened = new Map<string, string[]>()
  for (const f of rows) if (f.opened && (openedLevel === 0 || (openedLevel === 1 && isOpen(f)))) opened.set(f.opened, [...(opened.get(f.opened) ?? []), f.id])
  return {
    n: Math.min(input.state.n, MAX_N), c, ...(b ? { b } : {}),
    x: [...groups].map(([base, ids]) => ({ base, ids: ids.sort(byId) })), u: u.sort(byId),
    ...(opened.size ? { o: [...opened].map(([commit, ids]) => ({ commit, ids: ids.sort(byId) })) } : {}), i: Math.min(maxK, MAX_IDS), s: input.ledger.seen,
  }
}

export function composeCompact(input: CompactInput): CompactComposed {
  const first = composeOnce(input, !!input.fixes)
  if (!first.fallback) return first.out
  // A fix block that cannot stand alone is never posted; the same findings render again with their normal texts and no blocks.
  const again = composeOnce(input, false).out
  return { ...again, fixes: { ...again.fixes!, skipped: first.fallback } }
}

function composeOnce(input: CompactInput, fixesOn: boolean): { out: CompactComposed; fallback?: 'unbalanced' | 'fence' } {
  const footer = input.footer ?? DEFAULT_FOOTER
  const prior = input.retired ?? { fixed: 0, ignored: 0 }
  const allDrawable = input.findings.filter(drawable)
  const summary = input.summary && !input.notice ? cleanSummary(input.summary) : ''
  const style: RowStyle = { details: true, clean: footer.history === 'details' ? defangHtml : t => t }
  // Retired and untracked findings keep their numbers below i, so an id is never reused.
  const maxK = Math.max(input.ledger.ids, ...input.findings.map(f => f.k))
  const openAll = allDrawable.filter(isOpen).sort(byRank)

  const render = (layout: Layout): Rendered => {
    // The last resort lists nothing and keeps only counts and the state, so it can never outgrow the budget.
    const l: Layout = layout.minimal ? { ...layout, summary: 2 as const, retireFixed: Infinity, retireIgnored: Infinity, parkMore: OPEN_CAP, retireParked: Infinity, history: 0 } : layout
    const closed = allDrawable.filter(isClosed).sort(byK)
    const ignored = allDrawable.filter(f => f.status === 'ignored').sort(byK)
    const goneRows = [...closed.slice(0, l.retireFixed), ...ignored.slice(0, l.retireIgnored)]
    const gone = new Set(goneRows.map(f => f.id))
    const retired = { fixed: prior.fixed + Math.min(l.retireFixed, closed.length), ignored: prior.ignored + Math.min(l.retireIgnored, ignored.length) }

    const cap = Math.max(0, Math.min(OPEN_CAP, openAll.length) - l.parkMore)
    const shown = openAll.slice(0, cap)
    const parkedAll = openAll.slice(cap)
    const droppedParked = parkedAll.slice(Math.max(0, parkedAll.length - l.retireParked))
    const parked = parkedAll.slice(0, parkedAll.length - droppedParked.length)
    const firstPass = new Set(parkedAll.slice(0, l.parkMore).map(f => f.id))
    const untracked = (input.untracked ?? 0) + droppedParked.length
    const hidden = parked.length + untracked

    const short = new Set([
      ...shown.filter(f => f.severity === 'LOW').reverse().slice(0, l.shortLow),
      ...shown.filter(f => f.severity === 'MEDIUM').reverse().slice(0, l.shortMedium),
    ].map(f => f.id))
    const noFix = new Set(fixesOn ? [
      ...withFix(shown, 'LOW').reverse().slice(0, l.fixLow),
      ...withFix(shown, 'MEDIUM').reverse().slice(0, l.fixMedium),
      ...withFix(shown, 'HIGH').reverse().slice(0, l.fixHigh),
    ].map(f => f.id) : [])
    const drawn = fixesOn ? shown.filter(f => f.fix && !noFix.has(f.id)) : []
    const drawnIds = new Set(drawn.map(f => f.id))
    const textOf = (f: Finding): string => {
      const text = drawnIds.has(f.id) && f.fix!.free !== undefined ? f.fix!.free : f.body ?? ''
      return short.has(f.id) ? firstSentence(text, SHORT_EXPLANATION) : text
    }
    const blocks = shown.map(f => openBlock(short.has(f.id) || drawnIds.has(f.id) ? { ...f, body: textOf(f) } : f, style))
    const sections: string[] = []
    if (openAll.length === 0 && (allDrawable.some(f => !gone.has(f.id)) || !input.notice)) sections.push(NO_OPEN)
    if (hidden > 0) sections.push(openAll.length > 0 ? hiddenLine(parked.length, untracked) : untrackedLine(hidden))
    if (layout.minimal && openAll.length > 0) sections.push(severityCounts(openAll))
    const keptClosed = closed.filter(f => !gone.has(f.id))
    const keptIgnored = ignored.filter(f => !gone.has(f.id))
    if (keptClosed.length) sections.push(`**Fixed**\n\n${keptClosed.map(f => closedRow(f, style)).join('\n')}`)
    if (keptIgnored.length) sections.push(`**Ignored by developers**\n\n${keptIgnored.map(f => closedRow(f, style)).join('\n')}`)
    if (input.declined) sections.push(PARTIAL_FILTER_LINE)

    const parkedNotes = parked.filter(f => f.body && !(l.dropParkedNotes && firstPass.has(f.id)))
    const noted = [
      ...keptClosed.filter(f => f.body).slice(l.notesFixed),
      ...keptIgnored.filter(f => f.body).slice(l.notesIgnored),
      ...parkedNotes.slice(0, parkedNotes.length - Math.min(l.notesParked, parkedNotes.length)),
    ].sort(byK)
    const retiredLines = [
      ...(retired.fixed > 0 ? [`- ${retired.fixed} older fixed findings not listed`] : []),
      ...(retired.ignored > 0 ? [`- ${retired.ignored} older ignored findings not listed`] : []),
    ]
    const parts = historyWithCounts(input.historyText, shown.length, parked.length, untracked)
    const newLine = historyLine(input.state.n, input.head12.slice(0, 7), parts)
    const history = input.events ? [] : capHistory(input.refresh ? input.history : [...input.history, newLine])
    const printed = l.history > 0 ? history.slice(-l.history) : []
    // A notice reviewed nothing, so the count of completed reviews has to survive without history lines.
    const completedLine = input.notice && !input.refresh && input.completed !== undefined && !covers(printed, input.state.n) ? `${COMPLETED_PREFIX}${input.completed}` : ''
    const area = [
      printed.join('\n'),
      parked.length ? `${PARKED_HEADING}\n\n${parked.map(f => parkedRow(f, style)).join('\n')}` : '',
      noted.length ? `${NOTES_HEADING}\n\n${noted.map(f => noteLine(f, style)).join('\n')}` : '',
      retiredLines.join('\n'),
      completedLine,
    ].filter(Boolean).join('\n\n')
    const label = input.events ? 'Review details' : 'Review history'
    const wrapped = input.events && !area ? (footer.history === 'details' ? '' : '---') : footer.history === 'details' ? `<details><summary>${label}</summary>\n\n${area}\n\n</details>` : `---\n\n**${label}**\n\n${area}`

    const anyRows = openAll.length - droppedParked.length + keptClosed.length + keptIgnored.length > 0 || hidden > 0
    const summaryText = l.summary === 0 ? summary : l.summary === 1 ? firstSentence(summary, SHORT_EXPLANATION) : ''
    const head = [
      COMPACT_HEADER,
      input.notice ? CONTENT_FILTER_MARKER : '',
      input.notice ? CONTENT_FILTER_NOTICE_TEXT : '',
      summaryText ? summaryLine(summaryText, style) : '',
      anyRows && input.help !== false ? helpLine(input.help ?? 'mention') : '',
    ].filter(Boolean)
    const headLen = head.length
    const lines = [...head, ...sections, anyRows ? DISCLAIMER : '', wrapped].filter(Boolean)
    const stateRows = [...shown, ...parked, ...keptClosed, ...keptIgnored]
    const state = stateFields(stateRows, input, maxK, l.openToU, l.openedLevel)
    // Blocks are assembled with and without their fix suffix, so the fence and the stand-alone check compare like with like.
    const assemble = (blockSections: readonly string[]): string => [...lines.slice(0, headLen), ...blockSections, ...lines.slice(headLen)].join('\n\n')
    const plain = assemble(blocks)
    const fences = drawn.map(f => fenceFor(f.fix!.code, plain))
    const fenceTooLong = fences.some(f => f.length > MAX_FENCE)
    const above = drawn.length > 0 && !fenceTooLong ? assemble(blocks.map((b, i) => {
      const at = drawn.findIndex(f => f.id === shown[i].id)
      return at < 0 ? b : b + renderFixBlock(drawn[at].fix!.code, fences[at])
    })) : plain
    // The signature covers every line above the state line, fix blocks included, so it is made over the final text.
    const body = withStateV2(above, state, input.agentId, footer.state)
    return {
      ...(summaryText ? { summary: true as const } : {}), ...(input.refresh ? {} : { event: { n: input.state.n, c7: input.head12.slice(0, 7), parts } }), body, above, plain, drawn, fenceTooLong, collapsed: gone.size, retired, stateLen: lastNonEmptyLine(body).length,
      cap: { limit: OPEN_CAP, shown: shown.length, parked: parked.map(f => f.id), untracked },
      trim: { steps: [], retired: [...goneRows, ...droppedParked].map(f => f.id).sort(byId) },
    }
  }

  const fits = (c: Rendered): boolean => c.body.length <= BODY_BUDGET
  const stateFits = (c: Rendered): boolean => c.stateLen <= STATE_BUDGET
  let layout: Layout = { summary: 0, history: MAX_HISTORY, notesFixed: 0, notesIgnored: 0, retireFixed: 0, fixLow: 0, fixMedium: 0, fixHigh: 0, shortLow: 0, shortMedium: 0, retireIgnored: 0, notesParked: 0, parkMore: 0, dropParkedNotes: false, retireParked: 0, openToU: false, openedLevel: 0, minimal: false }
  let out = render(layout)
  // Every counted rung only grows, so the smallest count that satisfies the check is found by bisection.
  const widen = (key: Counted, max: number, ok: (c: Rendered) => boolean): boolean => {
    let lo = layout[key]
    let hi = Math.max(lo, max)
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (ok(render({ ...layout, [key]: mid }))) hi = mid
      else lo = mid + 1
    }
    layout = { ...layout, [key]: lo }
    out = render(layout)
    return ok(out)
  }
  const step = (patch: Partial<Layout>, ok: (c: Rendered) => boolean): boolean => { layout = { ...layout, ...patch }; out = render(layout); return ok(out) }

  const closedCount = allDrawable.filter(isClosed).length
  const ignoredCount = allDrawable.filter(f => f.status === 'ignored').length
  const steps: number[] = []
  if (!stateFits(out)) {
    const before = out.stateLen
    if (!step({ openedLevel: 1 }, stateFits)) step({ openedLevel: 2 }, stateFits)
    if (out.stateLen < before) steps.push(STEP.stateOpened)
  }
  if (!stateFits(out)) {
    if (!widen('retireFixed', closedCount, stateFits)) widen('retireIgnored', ignoredCount, stateFits)
    if (layout.retireFixed > 0 || layout.retireIgnored > 0) steps.push(STEP.stateRetire)
    if (!stateFits(out)) {
      const before = out.stateLen
      step({ openToU: true }, stateFits)
      if (out.stateLen < before) steps.push(STEP.stateToU)
    }
  }

  if (!fits(out)) {
    const noted = (rows: readonly Finding[]): number => rows.filter(f => f.body).length
    const closedNoted = noted(allDrawable.filter(isClosed))
    const ignoredNoted = noted(allDrawable.filter(f => f.status === 'ignored'))
    const lowShown = openAll.slice(0, OPEN_CAP).filter(f => f.severity === 'LOW').length
    const mediumShown = openAll.slice(0, OPEN_CAP).filter(f => f.severity === 'MEDIUM').length
    const fixCount = (sev: Severity): number => (fixesOn ? withFix(openAll.slice(0, OPEN_CAP), sev).length : 0)
    const historyLines = input.events ? 0 : input.refresh ? input.history.length : input.history.length + 1
    const maxPark = Math.min(OPEN_CAP, openAll.length)
    // Parking moves a block's text into a note, so it saves almost nothing alone; T2 is what makes each park pay.
    const park = (): boolean => {
      if (maxPark === 0) return false
      const before = layout
      if (widen('parkMore', maxPark, fits)) return true
      layout = { ...before, dropParkedNotes: true }
      return widen('parkMore', maxPark, fits)
    }
    const shortSummary = firstSentence(summary, SHORT_EXPLANATION)
    const ladder: Array<{ keys: Array<keyof Layout>; run: () => boolean; skip?: boolean }> = [
      { keys: ['summary'], skip: !summary, run: () => (shortSummary !== summary && step({ summary: 1 }, fits)) || step({ summary: 2 }, fits) },
      { keys: ['history'], skip: historyLines <= MIN_HISTORY, run: () => step({ history: MIN_HISTORY }, fits) },
      { keys: ['notesFixed'], run: () => widen('notesFixed', closedNoted, fits) },
      { keys: ['notesIgnored'], run: () => widen('notesIgnored', ignoredNoted, fits) },
      { keys: ['retireFixed'], run: () => widen('retireFixed', closedCount, fits) },
      { keys: ['fixLow'], skip: fixCount('LOW') === 0, run: () => widen('fixLow', fixCount('LOW'), fits) },
      { keys: ['fixMedium'], skip: fixCount('MEDIUM') === 0, run: () => widen('fixMedium', fixCount('MEDIUM'), fits) },
      { keys: ['shortLow'], run: () => widen('shortLow', lowShown, fits) },
      { keys: ['shortMedium'], run: () => widen('shortMedium', mediumShown, fits) },
      { keys: ['retireIgnored'], run: () => widen('retireIgnored', ignoredCount, fits) },
      { keys: ['notesParked'], run: () => widen('notesParked', Math.max(0, openAll.length - OPEN_CAP), fits) },
      { keys: ['fixHigh'], skip: fixCount('HIGH') === 0, run: () => widen('fixHigh', fixCount('HIGH'), fits) },
      { keys: ['parkMore', 'dropParkedNotes'], run: park },
      { keys: ['retireParked'], run: () => widen('retireParked', openAll.length, fits) },
      { keys: ['minimal'], run: () => step({ minimal: true }, fits) },
    ]
    for (const rung of ladder.filter(r => !r.skip)) {
      const before = layout
      const done = rung.run()
      for (const key of rung.keys) if (layout[key] !== before[key]) steps.push(STEP[key as keyof typeof STEP])
      if (done) break
    }
  }
  const candidates = input.fixes ? openAll.slice(0, out.cap.shown).filter(f => f.fix).length : 0
  const stats: FixStats = { rendered: out.drawn.length, fresh: out.drawn.filter(f => !f.fix!.carried).length, carried: out.drawn.filter(f => f.fix!.carried).length, trimmed: candidates - out.drawn.length }
  const flagged = input.fixes ? { fixes: stats } : {}
  const result: CompactComposed = { body: out.body, collapsed: out.collapsed, retired: out.retired, cap: out.cap, trim: { steps, retired: out.trim.retired }, ...flagged, ...(out.summary ? { summary: true as const } : {}), ...(out.event ? { event: out.event } : {}) }
  if (out.drawn.length === 0) return { out: result }
  if (out.fenceTooLong) return { out: result, fallback: 'fence' }
  // The state line is signed and posted in canonical form, so the blocks are compared in that form too.
  if (!blocksStandAlone(canonical(out.above), canonical(out.plain), out.drawn.map(f => canonical(f.fix!.code))) || hasUnclosedFence(out.plain)) return { out: result, fallback: 'unbalanced' }
  return { out: result }
}
