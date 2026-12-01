import { createProvider, type LLMUsage } from '../llm/provider.js'
import { getReplyPrompt } from '../review/client.js'
import { stripGeneratedFooters } from './markers.js'
import { cleanReason, isClosed, isOpen, recordedLine, stripRecordedLines, type Finding } from './compact-rows.js'
import { threadBlock, type RepliesRequest, type CallArgs, type ValidAnswer } from './replies-call.js'
import type { ThreadView, Question } from './replies.js'

const REPLY_MAX_TOKENS = 8000
const NAMED_RE = /\bF([1-9][0-9]{0,5})\b/g
const STOP = new Set(['this', 'that', 'with', 'from', 'have', 'will', 'there', 'their', 'about', 'finding', 'issue', 'should', 'would', 'could', 'change', 'function', 'method'])
const DISTINCTIVE_LEN = 6
const HEDGE = /\b(could|maybe|might|perhaps|probably|possibly|not sure|should we|i guess|if|unless)\b/i
const NEGATED = /\b(don't|do not|dont|not|never|no need to|shouldn't|should not|can't|cannot|won't)\s+(\w+\s+){0,2}(ignore|ignored|ignoring|accept|accepted|skip|dismiss|leave|reopen|reopened)\b/i

export const COMPACT_OVERLAY = `

COMPACT REVIEW REPLIES: the thread root is the review's single findings comment: findings with ids (F1, F2, ...), files, titles and statuses. Answer only the questions listed as pending.
- Return structured JSON only. Set "through" to the id of the newest pending question this answer covers. Do not write footers, signatures or marker lines.
- Identify: when a pending comment says the developer will not change the code in this PR for a finding (won't fix, by design, accepted risk, false positive, handled elsewhere, a follow-up PR), map their words to exactly one finding in that list. Use the id they wrote, else the file, the title or what the conversation was about. Add one entry to "decisions" with action "ignore", the finding id, the comment id, "matched_by" (id, file, title or context) and "quote": the full sentence that states the decision, copied exactly as written.
- Ambiguity: if more than one finding could be meant, or the decision is unclear, record nothing; ask which finding they mean and list the candidates by id and title.
- Reopen: when a comment says a fixed or ignored finding still applies or is not fixed, add a "decisions" entry with action "reopen" the same way.
- Not decisions: a question, a doubt, a suggestion, a promise to fix.
- You may disagree with the developer's reason ("You may see it differently, but I disagree: ..."); the decision is recorded either way.
- Never say that a status changed; the system writes that line.`

export interface RawDecision { id?: unknown; action?: unknown; comment_id?: unknown; quote?: unknown; matched_by?: unknown }
export interface DecisionLog { id: string; action: string; comment_id: string; matched_by: string; accepted: boolean; reason: string }
export interface AppliedDecision { id: string; action: 'ignored' | 'reopened'; by: string; commentId: string; quote: string }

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
  return { system: getReplyPrompt() + COMPACT_OVERLAY, user, schema }
}

// An Azure picker mention is an HTML anchor whose label (@Review Bot) would otherwise lead the sentence and break the quote match.
const HTML_MENTION = /<a\b[^>]*data-vss-mention[^>]*>[\s\S]*?<\/a>/gi

// Quoted lines and fenced code are other people's words or examples, so they can neither name a finding nor carry a decision.
const ownWords = (body: string): string => body.replace(HTML_MENTION, ' ').replace(/\r\n/g, '\n').split('\n').filter(l => !l.trimStart().startsWith('>')).join('\n').replace(/```[\s\S]*?```/g, ' ')

const norm = (s: string): string => s.replace(/[‘’]/g, "'").replace(/\s+/g, ' ').trim()

// Each sentence keeps its terminator so the question-mark veto still sees it; a dot inside a file name or a number is no boundary.
export function sentences(body: string): string[] {
  return ownWords(body).replace(/^(\s*@\S+)+/gm, ' ').split('\n').flatMap(line => norm(line).split(/(?<=[.!?;])\s+/)).map(s => s.trim()).filter(Boolean)
}

const words = (t: string): Set<string> => new Set((t.toLowerCase().match(/[a-z]{4,}/g) ?? []).filter(w => !STOP.has(w)))

interface GateArgs {
  raw: readonly RawDecision[]
  view: ThreadView
  throughId: string
  findings: readonly Finding[]
  isAgent: (commentId: string) => boolean
}

export function gateDecisions(a: GateArgs): { applied: AppliedDecision[]; log: DecisionLog[] } {
  const byId = new Map(a.findings.map(f => [f.id, f]))
  const questions = new Map<string, Question>(a.view.pending.map(q => [q.id, q]))
  const through = questions.get(a.throughId)
  const log: DecisionLog[] = []
  const candidates: Array<{ d: AppliedDecision; matchedBy: string; quote: string; row: Finding }> = []

  for (const r of a.raw) {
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
    let corroborated: boolean
    switch (entry.matched_by) {
      case 'id': corroborated = named.has(id); break
      case 'file': {
        const parts = (row.file ?? '').split('/')
        const base = parts.pop() ?? ''
        const shared = a.findings.filter(f => f.title !== undefined && f.file?.split('/').pop() === base).length > 1
        const needle = shared ? [...parts.slice(-1), base].join('/') : base
        corroborated = !!row.file && text.toLowerCase().includes(needle.toLowerCase())
        break
      }
      case 'title': {
        const t = words(row.title ?? '')
        const shared = [...words(quote)].filter(w => t.has(w))
        // One short shared word is generic chatter; a long one is usually an identifier (parseConfig, timeout).
        corroborated = shared.length >= 2 || shared.some(w => w.length >= DISTINCTIVE_LEN)
        break
      }
      case 'context': corroborated = context.size === 1 && context.has(id); break
      default: corroborated = false
    }
    if (!corroborated || (named.size > 0 && (!named.has(id) || entry.matched_by !== 'id'))) { reject('d2'); continue }
    const sentence = sentences(q.body).find(s => norm(s).toLowerCase() === quote.toLowerCase() || norm(s).replace(/[.!?;]+$/, '').toLowerCase() === quote.replace(/[.!?;]+$/, '').toLowerCase())
    if (!sentence || !quote) { reject('d3'); continue }
    if (sentence.includes('?') || HEDGE.test(sentence) || NEGATED.test(sentence)) { reject('d4'); continue }
    candidates.push({ d: { id, action: entry.action === 'ignore' ? 'ignored' : 'reopened', by: q.author, commentId: q.id, quote: cleanReason(sentence) }, matchedBy: entry.matched_by, quote: sentence, row })
    entry.reason = 'ok'
  }

  const entries = log.filter(e => e.reason === 'ok')
  const perId = new Map<string, number>()
  for (const c of candidates) perId.set(c.d.id, (perId.get(c.d.id) ?? 0) + 1)
  const perQuote = new Map<string, Set<string>>()
  for (const c of candidates) if (c.matchedBy !== 'id') perQuote.set(c.quote, (perQuote.get(c.quote) ?? new Set()).add(c.d.id))
  const applied: AppliedDecision[] = []
  candidates.forEach((c, i) => {
    const conflict = (perId.get(c.d.id) ?? 0) > 1 || (c.matchedBy !== 'id' && (perQuote.get(c.quote)?.size ?? 0) > 1)
    if (conflict) { entries[i].reason = 'd6'; return }
    const fits = c.d.action === 'ignored' ? isOpen(c.row) : isClosed(c.row) || c.row.status === 'ignored'
    if (!fits) { entries[i].reason = 'd5'; return }
    entries[i].accepted = true
    applied.push(c.d)
  })
  return { applied, log }
}

export function answerText(modelText: string, applied: readonly AppliedDecision[], findings: readonly Finding[]): string {
  const base = stripRecordedLines(stripGeneratedFooters(modelText).text).trim()
  const rows = applied.map(d => recordedLine(findings.find(f => f.id === d.id)!, { action: d.action, by: d.by, commentId: d.commentId, quote: d.quote }))
  const firstIgnore = applied.find(d => d.action === 'ignored')
  const hint = firstIgnore ? `If that is the wrong finding, or you change your mind, mention me and say ${firstIgnore.id} still applies.` : ''
  return [base, hint, ...rows].filter(Boolean).join('\n\n')
}

export interface CompactReplyArgs extends CallArgs { view: ThreadView; findings: readonly Finding[]; isAgent: (commentId: string) => boolean }

export async function runCompactSummaryReplies(args: CompactReplyArgs): Promise<{ answer: ValidAnswer | null; decisions: AppliedDecision[]; log: DecisionLog[]; usage: LLMUsage }> {
  const { system, user, schema } = compactSummaryRepliesRequest(args)
  const hasDecisions = 'decisions' in (schema.properties as object)
  const { object, usage } = await createProvider(args.apiKey).completeStructured<{ through?: unknown; text?: unknown; decisions?: unknown }>(
    system, user, schema, { model: args.model, maxTokens: REPLY_MAX_TOKENS, maxRetries: args.maxRetries, ...(hasDecisions ? { tolerateMissing: ['decisions'] } : {}) },
  )
  const q = args.view.pending.find(p => p.id === object?.through)
  const text = typeof object?.text === 'string' ? stripGeneratedFooters(object.text).text.trim() : ''
  if (!q || !text) return { answer: null, decisions: [], log: [], usage }
  const raw = Array.isArray(object?.decisions) ? (object.decisions as RawDecision[]).filter(d => d && typeof d === 'object') : []
  const { applied, log } = gateDecisions({ raw, view: args.view, throughId: q.id, findings: args.findings, isAgent: args.isAgent })
  return { answer: { target: args.view.target, rootId: args.view.rootId, through: q.id, text: answerText(text, applied, args.findings) }, decisions: applied, log, usage }
}
