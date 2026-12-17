// Pure drop-rule for "@-directed at someone else" replies. Over-drop-averse: a wrongly dropped
// reply is a silently unanswered question, so keep on any doubt (see docs/context/review/replies.md).

// Captures the inner id of @{…}, tolerating Atlassian's @{{uuid}} double-brace echo.
const MENTION_TOKEN = /@\{+([^{}]+)\}+/g
const LEADING_MENTION = /^@\{+([^{}]+)\}+/

// Mention ids seen in real Bitbucket payloads: legacy 24-hex, NNN:uuid, or a bare uuid. Anything
// else (e.g. @{vm.name} data-binding) is not an id and never counts as an address.
const ID_SHAPES = [/^[0-9a-f]{24}$/, /^\d+:[0-9a-f-]{36}$/, /^[0-9a-f-]{36}$/]

function isIdShaped(token: string): boolean {
  return ID_SHAPES.some(re => re.test(token))
}

// Templates like @{vm.name} live in code, and a quoted line repeats someone else's words; neither may read as an address.
// CommonMark fences: open and close only at a line start, a close is a run of the same character at least as long as the opener; an unclosed fence stays visible.
export function stripFences(body: string, listMarkers = false): string {
  const opener = new RegExp(`^ {0,3}${listMarkers ? '(?:(?:[-*+]|\\d+[.)])[ \\t]+)?' : ''}(\`{3,}|~{3,})(.*)$`)
  const lines = body.split('\n')
  const out: string[] = []
  let fence: { char: string; len: number; line: number; kept: number } | undefined
  lines.forEach((text, i) => {
    if (!fence) {
      const open = opener.exec(text)
      // A backtick fence's info string cannot hold a backtick, which makes a line like ```foo``` inline code.
      if (!open || (open[1][0] === '`' && open[2].includes('`'))) { out.push(text); return }
      fence = { char: open[1][0], len: open[1].length, line: i, kept: out.length }
      out.push(' ')
      return
    }
    const close = /^[ \t]*(`+|~+)[ \t\r]*$/.exec(text)
    if (close && close[1][0] === fence.char && close[1].length >= fence.len) fence = undefined
  })
  return (fence ? [...out.slice(0, fence.kept), ...lines.slice(fence.line)] : out).join('\n')
}

export function stripQuoted(body: string): string {
  // Windows line endings must not hide a fence or a quote, and an inline span never crosses a line.
  // A quoted line is decided on its original text, and an inline span leaves a placeholder so a line that started with code is not mistaken for a quote.
  return stripFences(body.replace(/\r\n?/g, '\n')).replace(/^[ \t]*>.*$/gm, ' ').replace(/(?<!`)(`+)(?!`)[^\n]*?(?<!`)\1(?!`)/g, ' code ')
}

export interface DropDecision {
  drop: boolean
  matchedToken?: string   // the leading mention that triggered the drop, for per-drop logging
}

export interface MentionVerdict {
  matched: boolean
  by?: 'id' | 'name'
  matchedWith?: string
  tokens: string[]
  reason: string
}

export interface MentionObservation { scope: string; commentId: string; seq: number; createdOn: string; authorIds: readonly string[]; verdict: MentionVerdict }

export const maskId = (s: string): string => (s.length > 8 ? `${s.slice(0, 4)}…${s.slice(-4)}` : s)

const maskIds = (ids: readonly string[]): string => ids.map(maskId).join(', ')

const GUID_TEXT = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const ID_IN_TEXT = new RegExp(`\\d+:${GUID_TEXT}|${GUID_TEXT}|(?<![0-9a-f])[0-9a-f]{24}(?![0-9a-f])`, 'gi')

// One pass over the finished line, so no id reaches a build log whichever field carried it.
function finishLine(line: string): string {
  return line.replace(ID_IN_TEXT, maskId).replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ').replace(/##(?=vso\[|\[)/gi, '## ')
}

// Comment text reaches a CI log, so control characters and log commands are defused.
const fragment = (t: string): string => {
  const clean = t.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ').replace(/##(?=vso\[|\[)/gi, '## ')
  return clean.length > FRAGMENT_WIDTH ? `${clean.slice(0, FRAGMENT_WIDTH - 1)}…` : clean
}

const ANGLE_MENTION = /@<([^<>\n]*)>/g
const WORD_MENTION = /(?<![\p{L}\p{N}_.])@[\p{L}\p{N}_][\p{L}\p{N}_.-]*/gu
const HTML_ANCHOR = /<a\b[^>]*data-vss-mention[^>]*>[\s\S]*?<\/a>/gi
const TOKEN_CAP = 5
const REASON_CAP = 3
const FRAGMENT_WIDTH = 60

// Mentions exactly as written, with account ids masked so a log never carries a full GUID.
function mentionTokens(text: string, foundIds: readonly string[]): string[] {
  const out: string[] = []
  // A @{…} that is not id-shaped is code or data, not a mention, so it is never shown.
  for (const m of text.matchAll(MENTION_TOKEN)) if (isIdShaped(m[1].toLowerCase())) out.push(`@{${maskId(m[1])}}`)
  let hidden = 0
  for (const m of text.matchAll(ANGLE_MENTION)) {
    if (isIdShaped(m[1].trim().toLowerCase())) out.push(`@<${maskId(m[1].trim())}>`)
    else if (looksLikeName(m[1])) out.push(`@<${m[1]}>`)
    else hidden++
  }
  // A plain @word or an @<…> that is not a name may be a secret or markup, so only how many there are is shown.
  const others = [...text.matchAll(WORD_MENTION)].length + hidden
  // A picker mention in HTML form leaves the id only in an attribute.
  for (const id of foundIds) if (!out.some(t => t.toLowerCase().includes(maskId(id).toLowerCase()))) out.push(`@<${maskId(id)}>`)
  const shown = out.slice(0, TOKEN_CAP - (others > 0 ? 1 : 0)).map(fragment)
  return others > 0 ? [...shown, `+${others} other mentions`] : shown
}

// Only a display name or an email is safe to print from an @<…>; anything else is markup or a secret.
const looksLikeName = (raw: string): boolean => /^[\p{L}\p{N} ._-]{1,40}$/u.test(raw.trim()) || /^[^\s@<>"'=/:]+@[^\s@<>"'=/:]+$/.test(raw.trim())

// A @{…} that is not id-shaped is data such as a PowerShell hashtable, so what is inside it is not a mention either.
function withoutDataBraces(text: string): string {
  let out = text
  for (let i = 0; i < 5; i++) {
    const next = out.replace(MENTION_TOKEN, (m, id: string) => (isIdShaped(id.toLowerCase()) ? m : ' '))
    if (next === out) break
    out = next
  }
  return out
}

// The agent is addressed anywhere, by id or name, even mid-sentence or after another mention.
export function mentionVerdict(body: string, agentIds: ReadonlySet<string>, agentNames: ReadonlySet<string>, syntax?: (body: string) => string[]): MentionVerdict {
  const text = withoutDataBraces(stripQuoted(body))
  const ids = (syntax ? syntax(text) : [...text.matchAll(MENTION_TOKEN)].map(m => m[1]).filter(t => isIdShaped(t.toLowerCase()))).map(i => i.toLowerCase())
  // A rendered mention carries the display name as its label, which is not the author naming the agent.
  const typed = text.replace(HTML_ANCHOR, ' ')
  const tokens = mentionTokens(typed, ids)
  const wanted = new Set([...agentIds].map(i => i.toLowerCase()))
  const hit = ids.find(id => wanted.has(id))
  if (hit) return { matched: true, by: 'id', matchedWith: maskId(hit), tokens, reason: `id ${maskId(hit)}` }
  // A picker-less plain-text @agentname the tokenizer can't see, or the same name typed inside angle brackets.
  const lower = typed.toLowerCase()
  const bracketed = [...lower.matchAll(ANGLE_MENTION)].map(m => m[1].trim())
  for (const name of agentNames) {
    if (name && (mentionsName(lower, '@' + name) || bracketed.includes(name))) return { matched: true, by: 'name', matchedWith: fragment(name), tokens, reason: `name "${fragment(name)}"` }
  }
  const reasons = ids.map(id => `id ${maskId(id)} is not an agent id`)
  const named = bracketed.filter(t => !isIdShaped(t))
  for (const t of named.filter(looksLikeName)) reasons.push(fragment(`${t} is not an agent name`))
  const words = (lower.match(WORD_MENTION) ?? []).length + named.filter(t => !looksLikeName(t)).length
  if (words > 0) reasons.push(words === 1 ? '1 @-word is not an agent name' : `${words} @-words are not agent names`)
  return { matched: false, tokens, reason: reasons.length > 0 ? reasons.slice(0, REASON_CAP).join('; ') : 'no mention token' }
}

export function mentionsAgent(body: string, agentIds: ReadonlySet<string>, agentNames: ReadonlySet<string>, syntax?: (body: string) => string[]): boolean {
  return mentionVerdict(body, agentIds, agentNames, syntax).matched
}

// console.info, not log: the frozen golden dry-run captures compare console.log output byte for byte.
export const logMention = (line: string): void => console.info(line)

export function mentionLine(scope: string, commentId: string, authorIds: readonly string[], v: MentionVerdict): string {
  const result = v.matched ? `match: ${v.by} ${v.by === 'name' ? `"${v.matchedWith}"` : v.matchedWith}` : `no match (${v.reason})`
  return finishLine(`  Mention check [${fragment(scope)}] comment ${fragment(commentId)} by ${authorIds.length > 0 ? maskIds(authorIds.map(fragment)) : 'unknown'}: tokens [${v.tokens.join(', ')}] -> ${result}`)
}

export function identityLine(ids: readonly string[], names: readonly string[], source: string, postedBy?: readonly string[]): string {
  return finishLine(`  Mention identity: agent ids [${maskIds(ids)}], names [${names.map(n => `"${fragment(n)}"`).join(', ')}] from ${source}${postedBy ? `; summary posted by ${postedBy.length > 0 ? maskIds(postedBy) : 'unknown'}` : ''}`)
}

// One count line and the newest detail line per run, so a busy PR does not flood the log.
export function mentionSummaryLines(observed: readonly MentionObservation[]): string[] {
  const withMention = observed.filter(o => o.verdict.tokens.length > 0)
  const lines = [finishLine(`  Mention check: ${withMention.length} unanswered comment(s) with a mention, ${withMention.filter(o => o.verdict.matched).length} addressed to the agent`)]
  const newest = withMention.reduce<MentionObservation | undefined>((best, o) => (!best || o.createdOn.localeCompare(best.createdOn) > 0 || (o.createdOn === best.createdOn && o.seq > best.seq) ? o : best), undefined)
  if (newest) lines.push(mentionLine(newest.scope, newest.commentId, newest.authorIds, newest.verdict))
  return lines
}

export const logMentionSummary = (observed: readonly MentionObservation[]): void => mentionSummaryLines(observed).forEach(logMention)

// Same shapes the compact view has always warned about: an id outside them can never match a picker mention.
export function hasMentionShapedId(ids: readonly string[]): boolean {
  return ids.some(i => /^[0-9a-f]{24}$/i.test(i) || /^[0-9]+:[0-9a-f-]{36}$/i.test(i))
}

// Word boundaries on both sides: a short agent name like "dev" is not found inside "@devon" or the email "alice@dev.co".
function mentionsName(lower: string, needle: string): boolean {
  const wordChar = /[\p{L}\p{N}_-]/u
  for (let at = lower.indexOf(needle); at !== -1; at = lower.indexOf(needle, at + 1)) {
    const before = at > 0 ? lower[at - 1] : undefined
    const next = lower[at + needle.length]
    // A dot followed by a letter or digit continues the name (@dev.ops); a sentence-ending dot does not.
    const dotted = next === '.' && /[\p{L}\p{N}]/u.test(lower[at + needle.length + 1] ?? '')
    if ((before === undefined || !wordChar.test(before)) && (next === undefined || !wordChar.test(next)) && !dotted) return true
  }
  return false
}

export function decideDirectedElsewhere(
  body: string,
  agentIds: ReadonlySet<string>,
  agentNames: ReadonlySet<string>,
): DropDecision {
  if (agentIds.size === 0) return { drop: false }
  const lead = stripQuoted(body).trim().match(LEADING_MENTION)
  if (!lead || !isIdShaped(lead[1].toLowerCase())) return { drop: false }
  if (mentionsAgent(body, agentIds, agentNames)) return { drop: false }
  return { drop: true, matchedToken: lead[1] }
}
