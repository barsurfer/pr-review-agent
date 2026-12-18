import { config } from '../config.js'
import { createProvider, type LLMUsage } from '../llm/provider.js'
import { sumAttempts } from '../llm/shared.js'
import { getReplyPrompt } from '../review/client.js'
import { replyModeFor } from '../review/reply-mode.js'
import { stripGeneratedFooters } from './markers.js'
import { stripFences } from '../vcs/mention-filter.js'
import { cleanReason, isClosed, isOpen, recordedLine, stripRecordedLines, type Finding, type Status } from './compact-rows.js'
import { guardStatusClaims, namedIds, statusPhrase, type StrippedClaim } from './reply-guard.js'
import { threadBlock, type RepliesRequest, type CallArgs, type ValidAnswer } from './replies-call.js'
import type { ThreadView, Question } from './replies.js'

const REPLY_MAX_TOKENS = 8000
const NAMED_RE = /\bF([1-9][0-9]{0,5})\b/g
const STOP = new Set(['this', 'that', 'with', 'from', 'have', 'will', 'there', 'their', 'about', 'finding', 'issue', 'should', 'would', 'could', 'change', 'function', 'method'])
const DISTINCTIVE_LEN = 6
const HEDGE = /\b(could|maybe|might|perhaps|probably|possibly|not sure|not convinced|should we|can we|i guess|if|unless)\b/i
const NEGATED = /\b(don't|do not|dont|not|never|no need to|shouldn't|should not|can't|cannot|won't)\s+(\w+\s+){0,3}(ignore|ignored|ignoring|accept|accepted|skip|dismiss|leave|reopen|reopened)\b/i
// Code operators that read as a question or a condition (`a?.b`, `x ?? y`, `if (x)`); backticks are not parsed, so only these exact tokens are neutralised.
const CODE_TOKENS = /\?\?|\?(?=[.:[(])|\bif\s*\(/gi
const vetoed = (sentence: string): boolean => { const s = sentence.replace(CODE_TOKENS, ' '); return s.includes('?') || HEDGE.test(s) || NEGATED.test(s) }

export const COMPACT_OVERLAY = `

COMPACT REVIEW REPLIES: the thread root is the review's single findings comment: findings with ids (F1, F2, ...), files, titles and statuses. Answer only the questions listed as pending.
- Return structured JSON only. Set "through" to the id of the newest pending question this answer covers. Do not write footers, signatures or marker lines.
- Identify: when a pending comment says the developer will not change the code in this PR for a finding (won't fix, by design, accepted risk, false positive, handled elsewhere, a follow-up PR), map their words to exactly one finding in that list. Use the id they wrote, else the file, the title or what the conversation was about. Add one entry to "decisions" with action "ignore", the finding id, the comment id, "matched_by" (id, file, title or context) and "quote": the full sentence that states the decision, copied exactly as written.
- Rebuttal: a developer's reasoned statement that a finding is wrong or does not apply (for example "F4 does not apply: the cache is cleared in shutdown().", with or without a fact about code outside the diff) is a false-positive decision. Record "ignore" and quote the sentence that states it plainly, not one with a condition or a question; a condition or an alternative in another sentence of the same comment does not make it a doubt. In this view the dispute rules above never keep a finding open against such a statement, and "not in the diff" is no reason to refuse it.
- Ambiguity: if more than one finding could be meant, or the decision is unclear, record nothing; ask which finding they mean and list the candidates by id and title.
- Reopen: when a comment says a fixed or ignored finding still applies or is not fixed, add a "decisions" entry with action "reopen" the same way.
- Not decisions: a question, a doubt, a suggestion, a promise to fix. For one of these, say that no decision was recorded and give the plain sentence that would record one, e.g. "F3 is intended because ...".
- A won't-fix decision ("by design", "intended", "accepted risk", "leave it", "false positive") is recorded, not disputed: the reply rules about dismissals and keeping the finding do not apply to it. Do not restate the decision; the system writes it. Never write "I disagree" or "You may see it differently" about a recorded decision. If the code still carries a real risk, add one sentence starting "For the human reviewer:" that names it.
- When every pending comment is a decision, "text" may be empty or only that one sentence.
- Status: you cannot withdraw, close, fix, ignore, reopen or mark a finding, and nothing you write changes a status; only the system does, and it writes that line itself. This replaces "that you withdraw the finding", "withdraw the finding" and "say that a later commit fixed it" in the rules above. A finding's status is the one the findings comment shows (open, fixed, ignored or code removed); a status in an earlier answer counts only when the findings comment shows it too. Never write that a finding was withdrawn, closed, recorded as ignored, marked fixed or is no longer open unless the findings comment shows that status.
- Assessment: you may say what you think of the current code, e.g. "The change in client.ts looks like it fixes F2." Then say how the finding closes: a later review closes it as fixed only when the change touches the finding's own lines, or lines within 3 of them, and a second check confirms it, so a fix in another file does not close it; or a developer records a decision in one plain sentence, e.g. "F3 is handled by ..." or "F3 is intended because ...".
- Several people: when the pending comments come from more than one person or ask different things, answer each in one short paragraph per person that starts with their name, each within the three-sentence limit. This replaces the rule to answer only the latest reply.`

// With cross-file fixes on, a review can close a finding from a change in another file, so the reply must not deny it.
export const COMPACT_OVERLAY_CROSS_FILE = COMPACT_OVERLAY.replace(
  "only when the change touches the finding's own lines, or lines within 3 of them, and a second check confirms it, so a fix in another file does not close it;",
  "when the change touches the finding's own lines, or lines within 3 of them, or when the review shows a change in another file fixes it, and a second check confirms it;",
)

export interface RawDecision { id?: unknown; action?: unknown; comment_id?: unknown; quote?: unknown; matched_by?: unknown }
export interface DecisionLog { id: string; action: string; comment_id: string; matched_by: string; accepted: boolean; reason: string; quote_sentences?: 2 | 3 }
export interface AppliedDecision { id: string; action: 'ignored' | 'reopened'; by: string; commentId: string; quote: string }
export interface NoopDecision { id: string; action: 'ignored' | 'reopened'; state: Finding['status']; closed?: number }

export function compactSummaryRepliesRequest(args: CallArgs & { view: ThreadView; findings: readonly Finding[] }): RepliesRequest {
  const pendingIds = args.view.pending.map(q => q.id)
  const ids = args.findings.filter(f => f.title !== undefined).map(f => f.id)
  const properties: Record<string, unknown> = { through: { type: 'string', enum: pendingIds }, text: { type: 'string' } }
  if (ids.length > 0) {
    properties.decisions = {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', enum: ids }, action: { type: 'string', enum: ['ignore', 'reopen'] }, comment_id: { type: 'string', enum: pendingIds },
          quote: { type: 'string' }, matched_by: { type: 'string', enum: ['id', 'file', 'title', 'context'] },
        },
        required: ['id', 'action', 'comment_id', 'quote', 'matched_by'],
        additionalProperties: false,
      },
    }
  }
  const schema = { type: 'object', properties, required: Object.keys(properties), additionalProperties: false }
  const user = [`## Diff:\n\`\`\`diff\n${args.diff}\n\`\`\``, threadBlock(args.view, args.head12)].join('\n\n')
  return { system: getReplyPrompt() + (config.review.compactCrossFileFixes ? COMPACT_OVERLAY_CROSS_FILE : COMPACT_OVERLAY), user, schema }
}

// An Azure picker mention is an HTML anchor whose label (@Review Bot) would otherwise lead the sentence and break the quote match.
// A picker mention of a multi-word name is @<Review Bot>, which \S+ would cut at the first space; a punctuation mark right after a mention goes with it.
const LEADING_MENTIONS = /^(\s*(?:@<[^<>\n]*>|@\{[^{}\n]*\}|@\S+)[,:;]?)+/gm
const HTML_MENTION = /<a\b[^>]*data-vss-mention[^>]*>[\s\S]*?<\/a>/gi

// Quoted lines and fenced code are other people's words or examples, so they can neither name a finding nor carry a decision.
const ownWords = (body: string): string => stripFences(body.replace(/\r\n?/g, '\n').replace(HTML_MENTION, ' ').split('\n').filter(l => !l.trimStart().startsWith('>')).join('\n').replace(/```[\s\S]*?```/g, ' '), true)

const norm = (s: string): string => s.replace(/[‘’]/g, "'").replace(/\s+/g, ' ').trim()

// Each sentence keeps its terminator so the question-mark veto still sees it; a dot inside a file name or a number is no boundary.
export function sentences(body: string): string[] {
  return ownWords(body).replace(LEADING_MENTIONS, ' ').split('\n').flatMap(line => norm(line).split(/(?<=[.!?;])\s+/)).map(s => s.trim()).filter(Boolean)
}

// A sentence split at ";" or by a hard wrap is still one statement; longer runs are not one decision.
const MAX_QUOTE_SENTENCES = 3

// A run never crosses a blank line, so paragraphs are split before the leading mentions are stripped.
const paragraphPieces = (body: string): string[][] => ownWords(body).split(/\n[ \t]*\n/)
  .map(p => p.replace(LEADING_MENTIONS, ' ').split('\n').flatMap(line => norm(line).split(/(?<=[.!?;])\s+/)).map(s => s.trim()).filter(Boolean))
  .filter(p => p.length > 0)

interface QuoteMatch { sentence: string; count: 1 | 2 | 3; before: string[] }

function matchQuote(body: string, quote: string): QuoteMatch | undefined {
  const bare = (s: string): string => s.replace(/[.!?;]+$/, '').toLowerCase()
  const same = (s: string): boolean => norm(s).toLowerCase() === quote.toLowerCase() || bare(norm(s)) === bare(quote)
  const paragraphs = paragraphPieces(body)
  for (const count of [1, 2, 3] as const) {
    if (count > MAX_QUOTE_SENTENCES) break
    for (const pieces of paragraphs) {
      for (let i = 0; i + count <= pieces.length; i++) {
        const run = pieces.slice(i, i + count).join(' ')
        if (same(run)) return { sentence: run, count, before: pieces.slice(0, i) }
      }
    }
  }
  return undefined
}

const idsOf = (s: string): string[] => [...s.replace(/@<[0-9a-f-]{36}>/gi, ' ').matchAll(NAMED_RE)].map(m => `F${m[1]}`)

// A sentence that points at another row ends the borrow: the topic changed.
function anchoredId(m: QuoteMatch, away: (s: string) => boolean): string | undefined {
  for (let k = m.before.length - 1; k >= 0; k--) {
    const ids = [...new Set(idsOf(m.before[k]))]
    if (ids.length > 0) return ids.length === 1 ? ids[0] : undefined
    if (away(m.before[k])) return undefined
  }
  return undefined
}

const words = (t: string): Set<string> => new Set((t.toLowerCase().match(/[a-z]{4,}/g) ?? []).filter(w => !STOP.has(w)))
const sharedTitle = (quote: string, title: string | undefined): string[] => { const t = words(title ?? ''); return [...words(quote)].filter(w => t.has(w)) }
// One short shared word is generic chatter; a long one is usually an identifier (parseConfig, timeout).
const titleHit = (quote: string, title: string | undefined): boolean => { const shared = sharedTitle(quote, title); return shared.length >= 2 || shared.some(w => w.length >= DISTINCTIVE_LEN) }
const fitsAction = (row: Finding, action: 'ignore' | 'reopen' | 'ignored' | 'reopened'): boolean => (action.startsWith('ignore') ? isOpen(row) : isClosed(row) || row.status === 'ignored')
// A basename shared by two titled rows' different paths needs its parent directory too, or it names neither.
const fileNeedle = (file: string, findings: readonly Finding[]): string => {
  const parts = file.split('/')
  const base = parts.pop() ?? ''
  const shared = new Set(findings.filter(f => f.title !== undefined && f.file?.split('/').pop() === base).map(f => f.file)).size > 1
  return (shared ? [...parts.slice(-1), base].join('/') : base).toLowerCase()
}
// A written path names a row only when it ends that row's path at a segment boundary, so cache.ts is not config-cache.ts and lib/cache.ts is not src/cache.ts.
const fileHit = (s: string, file: string | undefined, findings: readonly Finding[]): boolean => {
  if (!file) return false
  const path = `/${file.toLowerCase()}`
  const needle = fileNeedle(file, findings)
  return (s.toLowerCase().match(/[^\s`'"()<>,;:*]+/g) ?? []).some(t => {
    const tok = t.replace(/^\.?\/+/, '').replace(/[.!?]+$/, '')
    return tok.endsWith(needle) && path.endsWith(`/${tok}`)
  })
}

interface GateArgs {
  raw: readonly RawDecision[]
  view: ThreadView
  throughId: string
  findings: readonly Finding[]
  isAgent: (commentId: string) => boolean
}

export function gateDecisions(a: GateArgs): { applied: AppliedDecision[]; noop: NoopDecision[]; log: DecisionLog[] } {
  const byId = new Map(a.findings.map(f => [f.id, f]))
  const questions = new Map<string, Question>(a.view.pending.map(q => [q.id, q]))
  const through = questions.get(a.throughId)
  const log: DecisionLog[] = []
  const candidates: Array<{ d: AppliedDecision; matchedBy: string; quote: string; row: Finding }> = []

  // The model may repeat a decision; a repeat is the same decision, not a conflict.
  const seenRaw = new Set<string>()
  for (const r of a.raw) {
    const key = `${String(r.id)}|${String(r.action)}|${String(r.comment_id)}`
    if (seenRaw.has(key)) continue
    seenRaw.add(key)
    const id = typeof r.id === 'string' ? r.id : ''
    const entry: DecisionLog = { id, action: String(r.action ?? ''), comment_id: String(r.comment_id ?? ''), matched_by: String(r.matched_by ?? ''), accepted: false, reason: '' }
    log.push(entry)
    const reject = (reason: string): void => { entry.reason = reason }
    const row = byId.get(id)
    const q = questions.get(entry.comment_id)
    if (!row || !q || !through || q.seq > through.seq || (entry.action !== 'ignore' && entry.action !== 'reopen')) { reject('d1'); continue }
    // An Azure mention token carries a GUID whose segments can read as a finding id (-F312-).
    const text = ownWords(q.body).replace(/@<[0-9a-f-]{36}>/gi, ' ')
    const named = new Set([...text.matchAll(NAMED_RE)].map(m => `F${m[1]}`))
    const quote = typeof r.quote === 'string' ? norm(r.quote) : ''
    const parentId = a.view.comments.find(c => c.id === q.id)?.parentId
    const parent = parentId ? a.view.comments.find(c => c.id === parentId) : undefined
    const context = parent && a.isAgent(parent.id) ? new Set([...parent.body.matchAll(NAMED_RE)].map(m => `F${m[1]}`)) : new Set<string>()
    const act = entry.action as 'ignore' | 'reopen'
    // Another row's own file counts whatever its state; its title, or a file it shares with this row, only when the action fits it.
    const score = (s: string, f: Finding): number => {
      const eligible = f.id === id || fitsAction(f, act)
      return (fileHit(s, f.file, a.findings) && (eligible || f.file !== row.file) ? 1 : 0) + (eligible && titleHit(s, f.title) ? 1 : 0)
    }
    // A row proposed with the same quote and action is left to D6, which rejects the pair as ambiguous.
    const paired = new Set(a.raw.filter(x => x.action === entry.action && typeof x.quote === 'string' && norm(x.quote) === quote).map(x => x.id))
    const rival = (s: string): number => Math.max(0, ...a.findings.filter(f => f.id !== id && !paired.has(f.id)).map(f => score(s, f)))
    const elsewhere = (s: string): boolean => { const r = rival(s); return r > 0 && r >= score(s, row) }
    let corroborated: boolean
    switch (entry.matched_by) {
      case 'id': corroborated = named.has(id); break
      // A file named elsewhere in the comment counts only when the quote points at no other row and the comment names no other candidate's file.
      case 'file': corroborated = fileHit(quote, row.file, a.findings) ? !elsewhere(quote) : rival(quote) === 0 && fileHit(text, row.file, a.findings) && !a.findings.some(f => f.id !== id && fitsAction(f, act) && fileHit(text, f.file, a.findings)); break
      case 'title': corroborated = titleHit(quote, row.title) && !elsewhere(quote); break
      case 'context': corroborated = context.size === 1 && context.has(id); break
      default: corroborated = false
    }
    const match = quote ? matchQuote(q.body, quote) : undefined
    // In a comment that names ids, an id-less quote borrows the id of the nearest earlier sentence only when that names it alone and the quote points at no other row.
    const quoteIds = match ? idsOf(match.sentence) : []
    const tied = !match || (quoteIds.length > 0 ? quoteIds.includes(id) : anchoredId(match, elsewhere) === id && !elsewhere(match.sentence))
    if (named.size > 0 ? !named.has(id) || !tied : !corroborated) { reject('d2'); continue }
    if (!match) { reject('d3'); continue }
    const sentence = match.sentence
    if (match.count > 1) entry.quote_sentences = match.count as 2 | 3
    if (vetoed(sentence)) { reject('d4'); continue }
    candidates.push({ d: { id, action: entry.action === 'ignore' ? 'ignored' : 'reopened', by: q.author, commentId: q.id, quote: cleanReason(sentence) }, matchedBy: idsOf(sentence).includes(id) ? 'id' : named.size > 0 ? 'named' : entry.matched_by, quote: sentence, row })
    entry.reason = 'ok'
  }

  const entries = log.filter(e => e.reason === 'ok')
  const perId = new Map<string, number>()
  for (const c of candidates) perId.set(c.d.id, (perId.get(c.d.id) ?? 0) + 1)
  const perQuote = new Map<string, Set<string>>()
  for (const c of candidates) perQuote.set(c.quote, (perQuote.get(c.quote) ?? new Set()).add(c.d.id))
  const applied: AppliedDecision[] = []
  const noop: NoopDecision[] = []
  candidates.forEach((c, i) => {
    // A quote that names several findings is about all of them, or it is ambiguous.
    const uncovered = idsOf(c.quote).filter(o => o !== c.d.id && byId.has(o) && !candidates.some(x => x.d.id === o && x.quote === c.quote && x.d.action === c.d.action))
    const conflict = (perId.get(c.d.id) ?? 0) > 1 || uncovered.length > 0 || (c.matchedBy !== 'id' && (perQuote.get(c.quote)?.size ?? 0) > 1)
    if (conflict) { entries[i].reason = 'd6'; return }
    const fits = fitsAction(c.row, c.d.action)
    if (!fits) {
      entries[i].reason = 'd5'
      noop.push({ id: c.d.id, action: c.d.action, state: c.row.status, ...(c.row.closed !== undefined ? { closed: c.row.closed } : {}) })
      return
    }
    entries[i].accepted = true
    applied.push(c.d)
  })
  return { applied, noop, log }
}

const joinIds = (ids: readonly string[]): string => (ids.length < 2 ? ids.join('') : `${ids.slice(0, -1).join(', ')} and ${ids[ids.length - 1]}`)

function leadLine(applied: readonly AppliedDecision[]): string {
  const ids = (a: AppliedDecision['action']): string[] => applied.filter(d => d.action === a).map(d => d.id)
  const ignored = ids('ignored')
  const reopened = ids('reopened')
  return [ignored.length ? `Marked ${joinIds(ignored)} as ignored.` : '', reopened.length ? `Reopened ${joinIds(reopened)}.` : ''].filter(Boolean).join(' ')
}

// A decision on a finding that is already closed gets a plain statement instead of a rephrase request.
function noopLine(n: NoopDecision): string {
  if (n.action === 'reopened') return `${n.id} is already open, so there is nothing to reopen.`
  const at = n.closed !== undefined ? ` (review ${n.closed})` : ''
  if (n.state === 'fixed') return `${n.id} is already marked fixed${at}, so there is nothing to ignore.`
  if (n.state === 'removed') return `${n.id} is already closed because its code was removed${at}, so there is nothing to ignore.`
  return `${n.id} is already ignored.`
}

function undoHint(ignored: readonly string[]): string {
  if (ignored.length === 0) return ''
  const say = ignored.map(id => `"${id} still applies"`)
  const how = replyModeFor('compact', config.reply.mode) === 'on' ? 'Reply' : 'Mention me'
  return `Wrong finding, or changed your mind? ${how} and say ${say.length === 1 ? say[0] : `${say.slice(0, -1).join(', ')} or ${say[say.length - 1]}`}.`
}

const FID_RE = /\bF\d+\b/g
const DISPUTE_RE = /\bI disagree\b|see it differently/i

// A dispute sentence goes only when it names no finding beyond the decided ones; code and layout stay.
function filterDecisionText(text: string, decided: ReadonlySet<string>): string {
  let noted = false
  let fenced = false
  const out: string[] = []
  for (const line of text.split('\n')) {
    if (/^\s*(?:```|~~~)/.test(line)) { fenced = !fenced; out.push(line); continue }
    if (fenced) { out.push(line); continue }
    const indent = /^\s*/.exec(line)![0]
    const sentences = line.slice(indent.length).split(/(?<=[.!?])\s+/)
    const kept = sentences.filter(s => {
      if (DISPUTE_RE.test(s) && (s.match(FID_RE) ?? []).every(id => decided.has(id))) return false
      if (!s.startsWith('For the human reviewer:')) return true
      const keep = !noted
      noted = true
      return keep
    })
    if (kept.length === sentences.length) out.push(line)
    else if (kept.length > 0) out.push(indent + kept.join(' '))
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

export interface ReplyGuardLog { stripped: StrippedClaim[]; outcome: string[]; state_ids: string[]; provisional?: string[] }

export const OUTCOME_REASONS: ReadonlySet<string> = new Set(['d2', 'd3', 'd4', 'd6'])
const byNumber = (a: string, b: string): number => Number(a.slice(1)) - Number(b.slice(1))
const isPending = (s: Status): boolean => s === 'open' || s === 'reopened'

interface ComposeInput {
  modelText: string
  applied: readonly AppliedDecision[]
  noop: readonly NoopDecision[]
  rejected: readonly DecisionLog[]
  findings: readonly Finding[]
  mode: 'on' | 'mention'
  changed?: ReadonlySet<string>
  review?: number
}
export interface ComposedAnswer { text: string; kept: boolean; guard: ReplyGuardLog; fallbackText?: string }

export function composeAnswer(i: ComposeInput): ComposedAnswer {
  const { applied, noop, findings } = i
  const base = stripRecordedLines(stripGeneratedFooters(i.modelText).text).trim()
  const rows = new Map<string, Finding>(findings.map(f => [f.id, f]))
  const status = new Map<string, Status>(findings.map(f => [f.id, f.status]))
  for (const d of applied) status.set(d.id, d.action)
  const decided = new Set([...applied, ...noop].map(d => d.id))

  // Only ids that passed D2 are named; a d2 id may be the model's guess.
  const outcomeById = new Map<string, DecisionLog>()
  let nameless = false
  for (const e of i.rejected) {
    if (e.reason === 'd2') nameless = true
    else if (OUTCOME_REASONS.has(e.reason) && rows.has(e.id) && !decided.has(e.id)) outcomeById.set(e.id, e)
  }
  const byPhrase = new Map<string, string[]>()
  for (const id of [...outcomeById.keys()].sort(byNumber)) {
    const phrase = statusPhrase({ ...rows.get(id)!, status: status.get(id)! })
    byPhrase.set(phrase, [...(byPhrase.get(phrase) ?? []), id])
    console.log(`  Reply guard: no decision recorded for ${id} (${outcomeById.get(id)!.reason}) - outcome line written`)
  }
  const outcomeLines = [...byPhrase].map(([phrase, ids]) => `No decision was recorded for ${joinIds(ids)}; ${ids.length === 1 ? 'it is' : 'they are'} ${phrase}.`)
  if (nameless) outcomeLines.push('A decision was not recorded because the comment does not clearly name the finding; name it by its id, e.g. "F1 is intended because …".')

  const guarded = guardStatusClaims(base, status, new Set(applied.map(d => d.id)))
  const guardedText = guarded.stripped.length > 0 ? guarded.text : base
  const model = applied.length > 0 || noop.length > 0 ? filterDecisionText(guardedText, decided) : guardedText

  const outcomeIds = [...outcomeById.keys()]
  const stateIds = guarded.ids.filter(id => rows.has(id) && !decided.has(id) && !outcomeById.has(id))
  const asRow = (id: string): Finding => ({ ...rows.get(id)!, status: status.get(id)! })
  const open = stateIds.filter(id => isPending(status.get(id)!))
  const stateSentences = [
    ...(open.length > 0 ? [`${joinIds(open)} ${open.length === 1 ? 'is' : 'are'} still open.`] : []),
    ...stateIds.filter(id => !open.includes(id)).map(id => `${id} is ${statusPhrase(asRow(id))}.`),
  ]
  const firstOpen = [...outcomeIds, ...stateIds].filter(id => isPending(status.get(id)!)).sort(byNumber)[0]
  const via = i.mode === 'on' ? 'you reply with' : 'you mention me with'
  const howTo = firstOpen ? `An open finding closes when a later review confirms a fix, or when ${via} one plain sentence such as "${firstOpen} is intended because …".` : ''
  const reopens = outcomeIds.filter(id => outcomeById.get(id)!.action === 'reopen').sort(byNumber)
  const reopenHow = reopens.length > 0 ? `To reopen ${joinIds(reopens)}, ${i.mode === 'on' ? 'reply' : 'mention me'} and say "${reopens[0]} still applies".` : ''
  const truth = [...stateSentences, howTo, reopenHow].filter(Boolean).join(' ')

  const ledger = applied.map(d => recordedLine(rows.get(d.id)!, { action: d.action, by: d.by, commentId: d.commentId, quote: d.quote }))
  const lead = [leadLine(applied), ...noop.map(noopLine)]
  const body = [...lead, ...outcomeLines, model, truth].filter(Boolean)
  const tail = [undoHint(applied.filter(d => d.action === 'ignored').map(d => d.id)), ...ledger].filter(Boolean)

  const guard: ReplyGuardLog = { stripped: guarded.stripped, outcome: [...outcomeIds, ...(nameless ? ['?'] : [])], state_ids: stateIds }
  // A plain statement about a closed row ("already marked fixed") is as provisional as model text.
  const named = new Set([...namedIds([model, ...outcomeLines, ...noop.map(noopLine), truth].join('\n'))])
  const appliedIds = new Set(applied.map(d => d.id))
  const provisional = [...(i.changed ?? [])].filter(id => named.has(id) && !appliedIds.has(id)).sort(byNumber)
  if (provisional.length > 0 && i.review !== undefined) {
    guard.provisional = provisional
    const note = `*The findings comment could not be updated in this run, so the status of ${joinIds(provisional)} from review ${i.review} is not recorded yet; the next review checks ${provisional.length === 1 ? 'it' : 'them'} again.*`
    return { text: [...body, ...tail].join('\n\n'), kept: model.length > 0, guard, fallbackText: [...body, note, ...tail].join('\n\n') }
  }
  return { text: [...body, ...tail].join('\n\n'), kept: model.length > 0, guard }
}

const modeNow = (): 'on' | 'mention' => (replyModeFor('compact', config.reply.mode) === 'on' ? 'on' : 'mention')

export function answerText(modelText: string, applied: readonly AppliedDecision[], findings: readonly Finding[], noop: readonly NoopDecision[] = [], rejected: readonly DecisionLog[] = []): string {
  return composeAnswer({ modelText, applied, noop, rejected, findings, mode: modeNow() }).text
}

export interface CompactReplyArgs extends CallArgs { view: ThreadView; findings: readonly Finding[]; isAgent: (commentId: string) => boolean; changed?: ReadonlySet<string>; review?: number }

const rephraseText = (mode: string): string => `I could not produce an answer to this. Please rephrase it or add detail, then ${mode === 'on' ? 'reply again' : 'mention me again'}.`

type ReplyObject = { through?: unknown; text?: unknown; decisions?: unknown }

const sameEntry = (a: unknown) => (b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

export async function runCompactSummaryReplies(args: CompactReplyArgs): Promise<{ answer: ValidAnswer | null; decisions: AppliedDecision[]; log: DecisionLog[]; guard: ReplyGuardLog; usage: LLMUsage }> {
  const { system, user, schema } = compactSummaryRepliesRequest(args)
  const hasDecisions = 'decisions' in (schema.properties as object)
  const usages: LLMUsage[] = []
  const log: DecisionLog[] = []
  const guard: ReplyGuardLog = { stripped: [], outcome: [], state_ids: [] }
  const total = (): LLMUsage => (usages.length === 1 ? usages[0] : sumAttempts(...usages))
  const answerFor = (through: string, text: string): ValidAnswer => ({ target: args.view.target, rootId: args.view.rootId, through, text })
  const mode = modeNow()
  let outcomeOnly: ComposedAnswer | undefined
  // One resend when nothing usable comes back; a second empty answer gets the app's rephrase answer.
  for (let attempt = 0; ; attempt++) {
    let res: { object: ReplyObject; usage: LLMUsage }
    try {
      res = await createProvider(args.apiKey).completeStructured<ReplyObject>(
        system, user, schema, { model: args.model, maxTokens: REPLY_MAX_TOKENS, maxRetries: args.maxRetries, ...(hasDecisions ? { tolerateMissing: ['decisions'] } : {}) },
      )
    } catch (err: unknown) {
      const failed = (err as { usage?: LLMUsage } | null)?.usage
      // Same error object, so a ContentFilterError keeps its class while carrying every attempt's usage.
      if (err && typeof err === 'object' && (usages.length > 0 || failed)) (err as { usage?: LLMUsage }).usage = sumAttempts(...usages, ...(failed ? [failed] : []))
      throw err
    }
    const { object, usage } = res
    usages.push(usage)
    const q = args.view.pending.find(p => p.id === object?.through)
    const text = stripRecordedLines(typeof object?.text === 'string' ? stripGeneratedFooters(object.text).text : '').trim()
    if (q) {
      const raw = Array.isArray(object?.decisions) ? (object.decisions as RawDecision[]).filter(d => d && typeof d === 'object') : []
      const gated = gateDecisions({ raw, view: args.view, throughId: q.id, findings: args.findings, isAgent: args.isAgent })
      // A resend sees the same question, so an entry already logged is not logged again.
      for (const e of gated.log) if (!log.some(sameEntry(e))) log.push(e)
      const rejected = gated.log.filter(e => !e.accepted && OUTCOME_REASONS.has(e.reason))
      const composed = composeAnswer({ modelText: text, applied: gated.applied, noop: gated.noop, rejected, findings: args.findings, mode, ...(args.changed ? { changed: args.changed } : {}), ...(args.review !== undefined ? { review: args.review } : {}) })
      for (const s of composed.guard.stripped) if (!guard.stripped.some(sameEntry(s))) guard.stripped.push(s)
      for (const id of composed.guard.outcome) if (!guard.outcome.includes(id)) guard.outcome.push(id)
      for (const id of composed.guard.state_ids) if (!guard.state_ids.includes(id)) guard.state_ids.push(id)
      // Outcome lines alone are no content: a mis-quoted decision still gets its second attempt.
      outcomeOnly = rejected.length > 0 ? composed : undefined
      // A decision without text still posts: the app writes the lead line, the plain statements and the Recorded lines.
      if (composed.kept || gated.applied.length > 0 || gated.noop.length > 0) {
        if (composed.guard.provisional) guard.provisional = composed.guard.provisional
        const answer: ValidAnswer = { ...answerFor(q.id, composed.text), ...(composed.fallbackText ? { fallbackText: composed.fallbackText, provisional: composed.guard.provisional } : {}) }
        return { answer, decisions: gated.applied, log, guard, usage: total() }
      }
    }
    if (attempt === 1) {
      const newest = [...args.view.pending].sort((a, b) => b.seq - a.seq)[0]
      const target = q ?? newest
      if (!target) return { answer: null, decisions: [], log, guard, usage: total() }
      const text = q && outcomeOnly?.text ? outcomeOnly.text : rephraseText(mode)
      const fix = q && outcomeOnly?.text && outcomeOnly.fallbackText ? { fallbackText: outcomeOnly.fallbackText, provisional: outcomeOnly.guard.provisional } : {}
      if (outcomeOnly?.guard.provisional) guard.provisional = outcomeOnly.guard.provisional
      return { answer: { ...answerFor(target.id, text), ...fix }, decisions: [], log, guard, usage: total() }
    }
  }
}
