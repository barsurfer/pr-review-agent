import { splitSuggestedFixes } from '../review/suggested-fix.js'
import { classicWindow, type FindingFormat, type RootHead } from './finding-format.js'

export const HEADER_SOURCE = String.raw`^#### (F[1-9][0-9]{0,5}) · (HIGH|MEDIUM|LOW) – (.+)$`
const HEADER_RE = new RegExp(HEADER_SOURCE)
const PLAIN_LOC_RE = /^(.+?)(?::([0-9]+(?:-[0-9]+)?))?$/
const LOC_LINE_RE = /^`([^`]+)`(?: · (.*))?$/
const WAS_RE = /^was (F[1-9][0-9]{0,5}) \(dismissed\)$/
const GIST_MAX = 200

export interface ParsedFinding {
  id: string; status: 'open'; severity: 'HIGH' | 'MEDIUM' | 'LOW'; title: string; body: string
  fix?: string; locations: Array<{ path: string; start?: number; end?: number }>
}
export interface ParsedBlock { finding: ParsedFinding; meta?: string; raw: { lines?: string; fence?: string }; end: number }

// Callers pass lines already stripped of U+200B; only the header makes a block, and line 2 joins it only as a location line or a meta line the caller names.
export function readBlock(lines: readonly string[], i: number, metaOk?: RegExp): ParsedBlock | null {
  const h = HEADER_RE.exec((lines[i] ?? '').trimEnd())
  if (!h) return null
  const second = lines[i + 1]?.trimEnd() ?? ''
  const hasSecond = second !== '' && !second.startsWith('  ') && (LOC_LINE_RE.test(second) || !!metaOk?.test(second))
  const loc = hasSecond ? LOC_LINE_RE.exec(second) : null
  const meta = hasSecond ? (loc ? loc[2] : second) : undefined
  const from = hasSecond ? i + 2 : i + 1
  const bodyAt = [from, from + 1].find(k => lines[k] !== undefined && lines[k] !== '')
  const next = bodyAt === undefined ? undefined : lines[bodyAt]
  const body = next?.startsWith('  ') && !next.startsWith('   ') ? next.slice(2).trimEnd() : ''
  const lm = loc ? PLAIN_LOC_RE.exec(loc[1]) : null
  const [from1, to1] = lm?.[2] ? lm[2].split('-') : []
  const locations = lm ? [{ path: lm[1], ...(from1 !== undefined ? { start: Number(from1) } : {}), ...(to1 !== undefined ? { end: Number(to1) } : {}) }] : []
  return {
    finding: { id: h[1], status: 'open', severity: h[2] as ParsedFinding['severity'], title: h[3], body, locations },
    ...(meta ? { meta } : {}),
    raw: lm?.[2] ? { lines: lm[2] } : {},
    end: body ? bodyAt! : hasSecond ? i + 1 : i,
  }
}

interface Split { rawLines: string[]; lines: string[]; starts: number[]; fixes: Array<{ code: string; at: number; fence?: string }> }

// The cut keeps only the code, so the fence a block was written with is read back from the text it came from.
function fenceOf(text: string, code: string, from: number): { fence: string; to: number } | undefined {
  const open = /\n(`{3,})suggested-fix-v1\n/g
  open.lastIndex = from
  for (let m = open.exec(text); m; m = open.exec(text)) {
    const end = m.index + m[0].length
    if (text.startsWith(`${code}\n${m[1]}`, end)) return { fence: m[1], to: end + code.length }
  }
  return undefined
}

function split(body: string): Split {
  const cut = splitSuggestedFixes(body)
  const rawLines = cut.text.replace(/\r\n?/g, '\n').split('\n')
  const starts: number[] = []
  let at = 0
  for (const l of rawLines) { starts.push(at); at += l.length + 1 }
  const text = body.replace(/\r\n?/g, '\n')
  let from = 0
  const fixes = cut.blocks.map(b => {
    const found = fenceOf(text, b.code, from)
    if (found) from = found.to
    return { ...b, ...(found ? { fence: found.fence } : {}) }
  })
  return { rawLines, lines: rawLines.map(l => l.replace(/\u200b/g, '')), starts, fixes }
}

// A fix belongs to the block whose last raw line ends where the fix was cut out.
function withFix(s: Split, b: ParsedBlock): ParsedBlock {
  const stop = s.starts[b.end] + s.rawLines[b.end].length
  const fix = s.fixes.find(f => f.at === stop)
  return fix ? { ...b, finding: { ...b.finding, fix: fix.code }, raw: { ...b.raw, ...(fix.fence ? { fence: fix.fence } : {}) } } : b
}

function readAll(s: Split, from: number): ParsedBlock[] {
  const out: ParsedBlock[] = []
  let i = from
  while (i < s.lines.length) {
    while (i < s.lines.length && s.lines[i].trim() === '') i++
    const b = i < s.lines.length ? readBlock(s.lines, i) : null
    if (!b) break
    out.push(withFix(s, b))
    i = b.end + 1
  }
  return out
}

export const BlockFormat: FindingFormat & { isHeader(line: string): boolean } = {
  isHeader: line => HEADER_RE.test(line),
  hasFindings: body => body.replace(/\u200b/g, '').split(/\r\n|\r|\n/).some(l => HEADER_RE.test(l.trimEnd())),
  classic(body) {
    const s = split(body)
    const start = classicWindow(s.lines)
    return start < 0 ? [] : readAll(s, start)
  },
  root(body): RootHead {
    const s = split(body)
    const b = readBlock(s.lines, 0, WAS_RE)
    if (!b) return { severity: 'MEDIUM', title: (s.lines[0] ?? '').replace(/\s+/g, ' ').trim().slice(0, 100), gist: '' }
    const f = withFix(s, b).finding
    const was = b.meta ? WAS_RE.exec(b.meta)?.[1] : undefined
    const gist = [f.body, f.fix].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim().slice(0, GIST_MAX)
    return { severity: f.severity, title: f.title, ...(was ? { was } : {}), gist, block: true }
  },
}
