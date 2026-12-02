import { createHash } from 'crypto'
import { buildStateLine, buildStateLineV2, canonicalV2, parseStateLine, parseStateLineV2, lastNonEmptyLine, type StateForm, type StateV2 } from './markers.js'
import type { SummaryState } from './types.js'

export const MAX_COMMITS = 1000

// CRLF, trailing spaces and trailing blank lines must not change the signature.
export function canonical(above: string): string {
  return above.replace(/\r\n/g, '\n').split('\n').map(l => l.trimEnd()).join('\n').replace(/\n+$/, '')
}

const payload = (s: SummaryState): string => `n=${s.n}|commits=${s.commits.join(',')}`

export function sign(above: string, s: SummaryState, agentId: string): string {
  return createHash('sha256').update(`${canonical(above)}\n${payload(s)}\n${agentId}`).digest('hex').slice(0, 16)
}

export function withState(above: string, s: SummaryState, agentId: string): string {
  return `${canonical(above)}\n\n${buildStateLine(s.n, s.commits, sign(above, s, agentId))}`
}

export function splitState(body: string): { above: string; state: { n: number; commits: string[]; sig: string } } | null {
  const last = lastNonEmptyLine(body)
  const state = parseStateLine(last)
  if (!state) return null
  return { above: aboveLast(body), state }
}

function aboveLast(body: string): string {
  const lines = body.replace(/\r\n/g, '\n').split('\n')
  let i = lines.length - 1
  while (i >= 0 && lines[i].trim() === '') i--
  return lines.slice(0, i).join('\n')
}

export function verify(body: string, agentId: string): SummaryState | null {
  const split = splitState(body)
  if (!split) return null
  const s: SummaryState = { n: split.state.n, commits: split.state.commits }
  return sign(split.above, s, agentId) === split.state.sig ? s : null
}

// A commit seen again moves to the end, and only the newest MAX_COMMITS are kept.
export function addCommit(s: SummaryState, c12: string): SummaryState {
  const commits = [...s.commits.filter(c => c !== c12), c12]
  return { n: s.n, commits: commits.slice(-MAX_COMMITS) }
}

export type StateFields = Omit<StateV2, 'sig'>

// The v2 payload carries a version prefix so a v1 signature can never validate a v2 line or the reverse.
export function signV2(above: string, v: StateFields, signerId: string): string {
  const k = canonicalV2(v)
  // `o` joins the payload only when present, so a body signed before it existed still verifies.
  const text = `v2|n=${v.n}|c=${k.c}|b=${k.b}|x=${k.x}|u=${k.u}${k.o ? `|o=${k.o}` : ''}|i=${k.i}|s=${k.s}`
  return createHash('sha256').update(`${canonical(above)}\n${text}\n${signerId}`).digest('hex').slice(0, 16)
}

export function withStateV2(above: string, v: StateFields, signerId: string, form: StateForm): string {
  return `${canonical(above)}\n\n${buildStateLineV2(v, signV2(above, v, signerId), form)}`
}

export type AnySplit =
  | { version: 1; above: string; state: { n: number; commits: string[]; sig: string } }
  | { version: 2; above: string; state: StateV2 & { form: StateForm } }

export function splitAnyState(body: string): AnySplit | null {
  const v1 = splitState(body)
  if (v1) return { version: 1, ...v1 }
  const v2 = parseStateLineV2(lastNonEmptyLine(body))
  return v2 ? { version: 2, above: aboveLast(body), state: v2 } : null
}

// A line that is not in canonical form reads as tampered, so one logical state has one signed text.
export function verifyAny(body: string, agentId: string): { state: SummaryState; version: 1 | 2 } | null {
  const split = splitAnyState(body)
  if (!split) return null
  if (split.version === 1) { const s = verify(body, agentId); return s ? { state: s, version: 1 } : null }
  const { sig, form, ...fields } = split.state
  if (buildStateLineV2(fields, sig, form) !== lastNonEmptyLine(body).trimEnd()) return null
  return signV2(split.above, fields, agentId) === sig ? { state: { n: fields.n, commits: fields.c }, version: 2 } : null
}

// Removing the head from c must not move any row's base, so a removed default is pinned in b first.
export function resignV2(split: Extract<AnySplit, { version: 2 }>, head12: string, signerId: string): string {
  const { sig: _sig, form, ...v } = split.state
  const dflt = v.b ?? v.c[v.c.length - 1]
  const c = v.c.filter(h => h !== head12)
  const b = dflt && dflt !== c[c.length - 1] ? dflt : undefined
  const { b: _b, ...rest } = v
  return withStateV2(split.above, { ...rest, c, ...(b ? { b } : {}) }, signerId, form)
}
