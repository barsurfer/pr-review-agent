import { config } from '../config.js'
import { createProvider, type LLMUsage } from '../llm/provider.js'
import { sumAttempts } from '../llm/shared.js'
import { getReplyPrompt } from '../review/client.js'
import { replyModeFor } from '../review/reply-mode.js'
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
- Not decisions: a question, a doubt, a suggestion, a promise to fix. For one of these, say that no decision was recorded and give the plain sentence that would record one, e.g. "F3 is intended because ...".
- A won't-fix decision ("by design", "intended", "accepted risk", "leave it", "false positive") is recorded, not disputed: the reply rules about dismissals and keeping the finding do not apply to it. Do not restate the decision; the system writes it. Never write "I disagree" or "You may see it differently" about a recorded decision. If the code still carries a real risk, add one sentence starting "For the human reviewer:" that names it.
- When every pending comment is a decision, "text" may be empty or only that one sentence.
- Never say that a status changed; the system writes that line.`

export interface RawDecision { id?: unknown; action?: unknown; comment_id?: unknown; quote?: unknown; matched_by?: unknown }
export interface DecisionLog { id: string; action: string; comment_id: string; matched_by: string; accepted: boolean; reason: string }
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
  const noop: NoopDecision[] = []
  candidates.forEach((c, i) => {
    const conflict = (perId.get(c.d.id) ?? 0) > 1 || (c.matchedBy !== 'id' && (perQuote.get(c.quote)?.size ?? 0) > 1)
    if (conflict) { entries[i].reason = 'd6'; return }
    const fits = c.d.action === 'ignored' ? isOpen(c.row) : isClosed(c.row) || c.row.status === 'ignored'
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

export function answerText(modelText: string, applied: readonly AppliedDecision[], findings: readonly Finding[], noop: readonly NoopDecision[] = []): string {
  const base = stripRecordedLines(stripGeneratedFooters(modelText).text).trim()
  const rows = applied.map(d => recordedLine(findings.find(f => f.id === d.id)!, { action: d.action, by: d.by, commentId: d.commentId, quote: d.quote }))
  if (applied.length === 0 && noop.length === 0) return base
  const decided = new Set([...applied, ...noop].map(d => d.id))
  return [leadLine(applied), ...noop.map(noopLine), filterDecisionText(base, decided), undoHint(applied.filter(d => d.action === 'ignored').map(d => d.id)), ...rows].filter(Boolean).join('\n\n')
}

export interface CompactReplyArgs extends CallArgs { view: ThreadView; findings: readonly Finding[]; isAgent: (commentId: string) => boolean }

const rephraseText = (mode: string): string => `I could not produce an answer to this. Please rephrase it or add detail, then ${mode === 'on' ? 'reply again' : 'mention me again'}.`

type ReplyObject = { through?: unknown; text?: unknown; decisions?: unknown }

export async function runCompactSummaryReplies(args: CompactReplyArgs): Promise<{ answer: ValidAnswer | null; decisions: AppliedDecision[]; log: DecisionLog[]; usage: LLMUsage }> {
  const { system, user, schema } = compactSummaryRepliesRequest(args)
  const hasDecisions = 'decisions' in (schema.properties as object)
  const usages: LLMUsage[] = []
  const log: DecisionLog[] = []
  const total = (): LLMUsage => (usages.length === 1 ? usages[0] : sumAttempts(...usages))
  const answerFor = (through: string, text: string): ValidAnswer => ({ target: args.view.target, rootId: args.view.rootId, through, text })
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
      for (const e of gated.log) if (!log.some(l => JSON.stringify(l) === JSON.stringify(e))) log.push(e)
      // A decision without text still posts: the app writes the lead line, the plain statements and the Recorded lines.
      if (text || gated.applied.length > 0 || gated.noop.length > 0) return { answer: answerFor(q.id, answerText(text, gated.applied, args.findings, gated.noop)), decisions: gated.applied, log, usage: total() }
    }
    if (attempt === 1) {
      const newest = [...args.view.pending].sort((a, b) => b.seq - a.seq)[0]
      const target = q ?? newest
      if (!target) return { answer: null, decisions: [], log, usage: total() }
      return { answer: answerFor(target.id, rephraseText(replyModeFor('compact', config.reply.mode))), decisions: [], log, usage: total() }
    }
  }
}
