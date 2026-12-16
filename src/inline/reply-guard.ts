import type { Finding, Status } from './compact-rows.js'

export interface StrippedClaim { ids: string[]; claim: 'withdrawn' | 'fixed' | 'ignored' | 'closed' | 'reopened' | 'open' | 'removed' | 'decided' | 'action'; action?: true; text: string }

type Kind = StrippedClaim['claim']
interface Claim { kind: Kind; ids: string[]; action?: true; negated?: boolean }

const ID = String.raw`F[1-9][0-9]{0,5}`
const IDLIST = String.raw`${ID}(?:(?:\s*,\s*(?:and\s+|or\s+)?|\s+(?:and|or|to|through)\s+|\s*[-–]\s*)${ID})*`
const PRON = String.raw`it|this(?: finding| one| issue)?|that(?: finding| one| issue)?|they|these|those|both(?: of them)?|all(?: of them)?|the finding`
const DEC = String.raw`(?:the|a|an|this|that|your|their|its|my|our)\s+(?:[\w/'-]+\s+){0,2}?decisions?`
const DEC_OBJ = String.raw`\s+(?:to\s+(?:ignore|reopen|skip|keep|dismiss|close)|for|on|about)\s+`
const OBJ_PRON = String.raw`it|them|this(?: finding| one)?|that(?: finding| one)?|both(?: of them)?|all(?: of them)?`
const SUBJ = String.raw`(?<subj>${IDLIST}|${PRON}|${DEC}(?:${DEC_OBJ}(?:${IDLIST}|${OBJ_PRON}))?)`
const ADV = String.raw`(?:\s+(?:now|already|also|just|since|then|therefore|thus|so|still|effectively|officially|indeed|actually|finally|fully|clearly|definitely|properly|correctly|completely|successfully|currently|[a-z]+ly))*`
const AUX = String.raw`(?<cop>\s+(?:has|have|had)${ADV}(?<n1>\s+(?:not|never))?${ADV}\s+been|'s${ADV}\s+been|'ve${ADV}\s+been|\s+(?:hasn't|haven't|hadn't)${ADV}\s+been|\s+(?:isn't|aren't|wasn't|weren't)|\s+(?:is|are|was|were|be|been|being|gets|got|get|remains?|stays?|became|becomes?)|'s|'re)`
const NEG = String.raw`(?<neg>\s+(?:not|never))?`
const MARK = String.raw`(?:\s+(?:recorded|marked|logged|registered|listed|counted|treated|tracked|set|flagged|noted|shown|displayed|labell?ed)(?:\s+as)?)?`
const STATE = String.raw`(?<state>fixed|resolved|closed|ignored|dismissed|withdrawn|reopened|removed|open|no longer (?:open|tracked|listed|counted|active|pending)|(?<=\bas\s+)(?:ignore|dismiss))`
const FP = String.raw`\b(?:I|we|let\s+me|let\s+us)`
const CHAIN = String.raw`(?:'ve|'ll|'m|'d|\s+(?:have|has|had|will|would|shall|am|just|now|already|hereby|also|then|therefore|so|can|could|may|might|should|must|need\s+to|want\s+to|going\s+to|decided\s+to|go\s+ahead\s+and|went\s+ahead\s+and|gone\s+ahead\s+and))*`
const NEGW = String.raw`(?<neg>\s+(?:won't|will not|can't|cannot|can not|do not|don't|did not|didn't|am not|have not|haven't|has not|hasn't|never|could not|couldn't|should not|shouldn't|would not|wouldn't|may not|must not|not))?`
const CODE = 'handler|interceptor|function|method|code|class|filter|middleware|guard|catch|service|module|parser|loader|rule|check|test|linter|compiler|wrapper'

const C2 = new RegExp(String.raw`\b${SUBJ}${AUX}${ADV}${NEG}${ADV}${MARK}\s+${STATE}\b`, 'gi')
const C4B = new RegExp(String.raw`\b(?:recorded|records|marked|marks|logged|logs|flagged|flags|labels|labell?ed|shows?|showed|lists?|listed|displays?|displayed|keeps|kept)\s+${SUBJ}\s+as\s+${STATE}\b`, 'gi')
const C7 = new RegExp(String.raw`\b${DEC}(?:${DEC_OBJ}(?<subj>${IDLIST}|${OBJ_PRON}))?${AUX}${ADV}${NEG}${ADV}\s+(?:recorded|logged|registered|saved|applied|noted|accepted)\b(?!\s+as\b)(?!\s+(?:when|once|only\s+when|if|after)\b)`, 'gi')
const C8 = new RegExp(String.raw`${FP}${CHAIN}${NEGW}${CHAIN}\s+(?:recorded|record|logged|log|noted|note|saved|save|registered|register|applied|apply)\s+${DEC}`, 'gi')
// A second predicate shares the first one's subject: "F8 is checked and marked as fixed".
const COORD = String.raw`(?:(?!\bF[1-9])[^.;:!?]){0,80}?\s(?:and|but)${ADV}(?:\s+(?:is|are|was|were|has\s+been|have\s+been|got|gets|remains?|stays?))?${ADV}(?<neg>\s+(?:not|never))?${MARK}\s+${STATE}\b`
const C9 = new RegExp(String.raw`\b${SUBJ}\s+(?:is|are|was|were|has\s+been|have\s+been|remains?|stays?)\b${COORD}`, 'gi')
const C9_NEXT = new RegExp(COORD, 'iy')
const SINGULAR = /(?:^|\s)(?:it|this|that|this (?:finding|one|issue)|that (?:finding|one|issue)|the finding)$/i
const SUBJ_BEFORE = new RegExp(String.raw`\b(?:${IDLIST}|${PRON})\s*$`, 'i')
const C6 = /(?:\s(?:is|are|was|were)|^)\s*(?<state>no longer (?:open|tracked|listed|counted|active|pending))\b/gi
const C1 = /\b(?:withdr(?:aw|aws|awing|awn|ew|awal)|retract(?:s|ed|ing)?)\b/gi
const FIRST_PERSON = /\b(?:I|we|my|our|me|us)\b/i
const FINDING_PRON = /\b(?:it|this|that|they|these|those|both|the finding)\b/i
// Only the app records a decision, so any first-person state action by the bot is false whatever the status.
const C3 = new RegExp(String.raw`${FP}${CHAIN}${NEGW}${CHAIN}\s+(?<verb>clos(?:e|ed|ing)|ignor(?:e|ed|ing)|dismiss(?:ed|ing)?|resolv(?:e|ed|ing)|reopen(?:ed|ing)?)\s+${SUBJ}\b`, 'gi')
const C4A = new RegExp(String.raw`${FP}${CHAIN}${NEGW}${CHAIN}\s+(?:recorded|record|marked|mark|logged|log|flagged|flag|set|considered|consider|treated|treat|counted|count)\s+${SUBJ}(?:\s+as)?\s+${STATE}\b`, 'gi')
const C5 = new RegExp(String.raw`^(?<neg>(?:not|never)\s+)?(?:reopened|closed|resolved|ignored|dismissed|marked|recorded|logged)\s+(?:${IDLIST})\b`, 'gi')

const BOUNDARY = /[,;:(—–]|\s-\s/g
const COND = /^(?:if|once|until|unless|whether)\b/i
const HEDGE_PREFIX = /(?:\b(?:i|we)\s+(?:(?:would|might)\s+)?(?:think|believe|suspect|expect|assume|guess)|\b(?:it\s+)?(?:(?:would|might|may)\s+)?(?:seems?|appears?|looks?)(?:\s+like|\s+as\s+if|\s+as\s+though)?|\b(?:likely|probably|perhaps|maybe|possibly|presumably|apparently))(?:\s+that)?\s*$/i
const HEDGE_ADV = /\b(?:probably|likely|possibly|perhaps|maybe|apparently|presumably|arguably|partially|partly|mostly|largely|supposedly|seemingly|hopefully)\b/i
const NEG_BEFORE = /\b(?:not|never|won't|can't|cannot|don't|doesn't|didn't|isn't|wasn't|haven't|hasn't|nobody|no one)\s+(?:\w+\s+){0,2}$/i
const MODAL_BEFORE = /\b(?:would|could|might|may|should|can)\s+(?:\w+\s+)?$/i
// "You listed F8 as fixed" reports what someone else said, which the bot may correct.
const OTHERS_BEFORE = /\b(?:you|(?:an?|the|my|earlier|previous)\s+(?:earlier\s+|previous\s+)?answers?)\s+$/i
// "ignored by the handler" is code; "ignored by the reviewer" is a status claim and is checked.
const CODE_SENSE = new RegExp(String.raw`^\s+by\s+(?:the|a|an|its|this|that|these|those)\s+(?:[\w.'-]+\s+){0,3}?(?:${CODE})(?:s|es)?\b`, 'i')
const BY_ME = /^\s+by\s+(?:me|us|the bot|this bot)\b/i

const LABEL = /^(?![^:\n]*\bF[1-9])(?:[A-Z][\w'’.-]*\s){0,3}[A-Z][\w'’.-]*:\s+/

const SENTENCE_CUT = 300
const RECORD_CUT = 200

const clausePrefix = (s: string, at: number): string => {
  let start = 0
  for (const m of s.slice(0, at).matchAll(BOUNDARY)) start = m.index! + m[0].length
  return s.slice(start, at)
}
const exempt = (s: string, at: number): boolean => { const p = clausePrefix(s, at); return COND.test(p.trim()) || HEDGE_PREFIX.test(p) }

function kindOf(word: string): Kind {
  const w = word.toLowerCase()
  if (w.startsWith('withdr') || w.startsWith('retract')) return 'withdrawn'
  if (w.startsWith('no longer')) return 'closed'
  if (w === 'fixed' || w.startsWith('resolv')) return 'fixed'
  if (w.startsWith('ignor') || w.startsWith('dismiss')) return 'ignored'
  if (w.startsWith('reopen')) return 'reopened'
  if (w === 'open') return 'open'
  if (w === 'removed') return 'removed'
  return 'closed'
}

function idsIn(s: string): string[] {
  const out = new Set<string>()
  for (const m of s.matchAll(new RegExp(String.raw`\b(${ID})(?:\s*(?:to|through|-|–)\s*(${ID}))?\b`, 'g'))) {
    const a = Number(m[1].slice(1))
    const b = m[2] ? Number(m[2].slice(1)) : a
    for (let k = a; k <= Math.min(b, a + 50); k++) out.add(`F${k}`)
  }
  return [...out]
}

function holds(kind: Kind, st: Status): boolean {
  if (kind === 'withdrawn' || kind === 'action') return false
  if (kind === 'fixed') return st === 'fixed'
  if (kind === 'ignored') return st === 'ignored'
  if (kind === 'reopened') return st === 'reopened'
  if (kind === 'open') return st === 'open' || st === 'reopened'
  if (kind === 'removed') return st === 'removed'
  return st !== 'open' && st !== 'reopened'
}

const unwrap = (s: string): string => s.replace(/`(F[1-9][0-9]{0,5})`/g, '$1').replace(/\*\*|__/g, '').replace(/[’]/g, "'")
// Masking keeps offsets, so ids can be read from the unmasked text while quoted words stay out of the claim patterns.
const mask = (s: string): string => s.replace(/"[^"\n]*"|“[^”\n]*”|`[^`\n]*`/g, m => ' '.repeat(m.length))

function claimsIn(plain: string, prevIds: readonly string[]): Claim[] {
  const s = mask(plain)
  const all = idsIn(plain)
  const attach = (subj: string | undefined, at: number): string[] => {
    if (subj && new RegExp(`^${IDLIST}$`, 'i').test(subj.trim())) return idsIn(subj)
    // A singular pronoun is the nearest id before it, not every id of the sentence.
    const nearest = [...plain.slice(0, at).matchAll(new RegExp(String.raw`\b${ID}\b`, 'g'))].pop()
    if (nearest && subj && SINGULAR.test(subj.trim())) return [nearest[0]]
    const before = idsIn(plain.slice(0, at))
    return before.length ? before : all.length ? all : [...prevIds]
  }
  const out: Claim[] = []
  // "The withdraw handler never releases the lock" is about code; a withdrawal claim names a finding, the bot, or a finding pronoun.
  const aboutFinding = all.length > 0 || FIRST_PERSON.test(s) || (prevIds.length > 0 && FINDING_PRON.test(s))
  for (const m of s.matchAll(C1)) if (aboutFinding && !NEG_BEFORE.test(s.slice(0, m.index))) out.push({ kind: 'withdrawn', ids: all.length ? all : [...prevIds], action: true })
  for (const re of [C3, C4A]) {
    for (const m of s.matchAll(re)) {
      if (!m.groups!.neg) out.push({ kind: kindOf(m.groups!.state ?? m.groups!.verb), ids: attach(m.groups!.subj, m.index!), action: true })
    }
  }
  for (const m of s.matchAll(C5)) if (!m.groups!.neg) out.push({ kind: 'action', ids: idsIn(m[0]), action: true })
  for (const m of s.matchAll(C8)) if (!m.groups!.neg) out.push({ kind: 'decided', ids: attach(undefined, s.length), action: true })
  for (const m of s.matchAll(C2)) {
    const kind = kindOf(m.groups!.state)
    if (kind === 'withdrawn') continue
    const after = s.slice(m.index! + m[0].length)
    if (BY_ME.test(after)) {
      if (!/n't/.test(m.groups!.cop) && !m.groups!.neg && !m.groups!.n1) out.push({ kind, ids: attach(m.groups!.subj, m.index!), action: true })
      continue
    }
    if (kind === 'ignored' && CODE_SENSE.test(after)) continue
    if (exempt(s, m.index!) || HEDGE_ADV.test(m[0])) continue
    out.push({ kind, ids: attach(m.groups!.subj, m.index!), negated: /n't/.test(m.groups!.cop) || !!m.groups!.neg || !!m.groups!.n1 })
  }
  for (const m of s.matchAll(C4B)) {
    if (exempt(s, m.index!) || MODAL_BEFORE.test(s.slice(0, m.index)) || OTHERS_BEFORE.test(s.slice(0, m.index))) continue
    const kind = kindOf(m.groups!.state)
    if (kind === 'ignored' && CODE_SENSE.test(s.slice(m.index! + m[0].length))) continue
    out.push({ kind, ids: attach(m.groups!.subj, m.index!), negated: NEG_BEFORE.test(s.slice(0, m.index)) })
  }
  for (const m of s.matchAll(C7)) {
    if (exempt(s, m.index!) || HEDGE_ADV.test(m[0])) continue
    out.push({ kind: 'decided', ids: attach(m.groups!.subj, m.index!), negated: /n't/.test(m.groups!.cop) || !!m.groups!.neg || !!m.groups!.n1 })
  }
  for (const m of s.matchAll(C9)) {
    if (exempt(s, m.index!) || HEDGE_ADV.test(m[0])) continue
    const ids = attach(m.groups!.subj, m.index!)
    // Every further "and/but <state>" shares the same subject.
    for (let p: RegExpExecArray | null = m, end = m.index! + m[0].length; p; ) {
      const kind = kindOf(p.groups!.state)
      if (kind !== 'withdrawn' && !(kind === 'ignored' && CODE_SENSE.test(s.slice(end))) && !HEDGE_ADV.test(p[0])) out.push({ kind, ids, negated: !!p.groups!.neg })
      C9_NEXT.lastIndex = end
      p = C9_NEXT.exec(s)
      if (p) end = p.index + p[0].length
    }
  }
  for (const m of s.matchAll(C6)) {
    // With its own subject the clause is a C2 claim about that id alone.
    if (exempt(s, m.index!) || SUBJ_BEFORE.test(s.slice(0, m.index))) continue
    // An elided subject is the nearest id run before the clause, not every id of the sentence.
    const last = [...plain.slice(0, m.index).matchAll(new RegExp(IDLIST, 'g'))].pop()
    out.push({ kind: 'closed', ids: last ? idsIn(last[0]) : all.length ? all : [...prevIds] })
  }
  return out
}

function falseClaim(sentence: string, prevIds: readonly string[], rows: ReadonlyMap<string, Status>, recorded: ReadonlySet<string>): Claim | null {
  for (const c of claimsIn(unwrap(sentence), prevIds)) {
    if (c.action) return c
    const known = c.ids.filter(id => rows.has(id))
    if (known.length === 0) continue
    // A decision is recorded only by this answer's applied decisions, whatever the row showed before.
    const truth = (id: string): boolean => (c.kind === 'decided' ? recorded.has(id) : holds(c.kind, rows.get(id)!))
    if (!known.every(id => (c.negated ? !truth(id) : truth(id)))) return c
  }
  return null
}

const cut = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}…` : s)
const byNumber = (a: string, b: string): number => Number(a.slice(1)) - Number(b.slice(1))

// Claims are checked against the rows this run plans to write; the writer corrects the answer when that write does not land.
export function guardStatusClaims(text: string, rows: ReadonlyMap<string, Status>, recorded: ReadonlySet<string> = new Set()): { text: string; stripped: StrippedClaim[]; ids: string[] } {
  const stripped: StrippedClaim[] = []
  const stateIds = new Set<string>()
  const out: string[] = []
  let fenced = false
  let prev: string[] = []
  for (const line of text.split('\n')) {
    if (/^\s*(?:```|~~~)/.test(line)) { fenced = !fenced; out.push(line); continue }
    if (fenced || line.trimStart().startsWith('>')) { out.push(line); continue }
    if (line.trim() === '') { prev = []; out.push(line); continue }
    const lead = /^\s*(?:(?:[-*+]|\d+[.)])\s+)?/.exec(line)![0]
    const sentences = line.slice(lead.length).split(/(?<=[.!?])\s+/)
    const kept: string[] = []
    let label = ''
    for (const [i, sentence] of sentences.entries()) {
      const named = idsIn(unwrap(sentence))
      const c = falseClaim(sentence, prev, rows, recorded)
      if (named.length > 0) prev = named
      // A sentence that opens with its own "Name:" starts the next person, so the removed lead is not carried onto it.
      if (!c) { kept.push((LABEL.test(sentence) ? '' : label) + sentence); label = ''; continue }
      // A per-person paragraph keeps its "Name:" lead when its first sentence goes.
      if (i === 0) label = LABEL.exec(sentence)?.[0] ?? ''
      const ids = [...new Set([...named, ...c.ids])].sort(byNumber)
      for (const id of ids) stateIds.add(id)
      stripped.push({ ids, claim: c.kind, ...(c.action ? { action: true as const } : {}), text: cut(sentence, RECORD_CUT) })
      console.log(`  Reply guard: removed a status claim (${c.action ? 'action' : 'status'} ${c.kind} ${ids.join(',')}): "${cut(sentence, SENTENCE_CUT)}"`)
    }
    if (kept.length === sentences.length) out.push(line)
    else if (kept.length > 0) out.push(lead + kept.join(' '))
  }
  return { text: out.join('\n').replace(/\n{3,}/g, '\n\n').trim(), stripped, ids: [...stateIds].sort(byNumber) }
}

export function statusPhrase(f: Pick<Finding, 'status' | 'closed'>): string {
  const at = f.closed !== undefined ? ` (review ${f.closed})` : ''
  if (f.status === 'fixed') return `marked fixed${at}`
  if (f.status === 'removed') return `closed because its code was removed${at}`
  if (f.status === 'ignored') return 'ignored'
  return 'still open'
}

export const namedIds = (text: string): string[] => idsIn(text)
