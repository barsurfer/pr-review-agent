// Leaf: suggested-fix reads the fix label and marker at load, so importing any module that imports this one would hit a TDZ error.
import { sanitizeTitle } from '../inline/rows.js'
import type { RenderedFinding } from '../review/formatter.js'
import { defangHtml, type Markup } from './markup.js'

export { defangHtml }

export const TITLELESS = '(title not recorded)'

const SEVERITIES: ReadonlySet<string> = new Set(['HIGH', 'MEDIUM', 'LOW'])
// Only these labels fit the header the reader accepts, so every writer asks here whether a block can carry the severity.
export const isBlockSeverity = (s: string): boolean => SEVERITIES.has(s)
const BODY_MAX = 800

// U+200B is dropped so a signed Bitbucket body never carries it; Azure adds its defang after cleaning.
export const oneLine = (t: string): string => t.replace(/\u200b/g, '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()

// A gist cut mid-word ("throws a Ty…") reads like a glitch, so it ends at the last whole word.
export function wordCut(s: string, max: number): string {
  if (s.length <= max) return s
  const head = s.slice(0, max - 1)
  const space = head.lastIndexOf(' ')
  return (space > max / 2 ? head.slice(0, space) : head).trimEnd() + '…'
}

// The ladder already shortens explanations, so this only stops a runaway body; it ends on a whole sentence and the ellipsis still says text was dropped.
export function sentenceCut(s: string, max: number): string {
  if (s.length <= max) return s
  // The whitespace must be inside the slice, so a dot inside a token at the cut ("config.ts") is not a sentence end.
  const end = [...s.slice(0, max - 1).matchAll(/[.!?](?=\s)/g)].map(m => m.index! + 1).pop()
  return end !== undefined && end > max / 2 ? `${s.slice(0, end)} …` : wordCut(s, max)
}

// A run of three or more fence characters could open a block in the viewer or hide a later row from the parser.
export const cleanBody = (t: string): string => sentenceCut(oneLine(t).replace(/`{3,}|~{3,}/g, '`'), BODY_MAX)
export const cleanFile = (f: string): string => oneLine(f).replace(/`/g, "'").replace(/\s·\s/g, ' ')
export const rowTitle = (t: string | undefined): string => sanitizeTitle(t ?? TITLELESS).replace(/\s·\s/g, ' ')

export const locText = (f: { file?: string; lines?: string }): string => (f.file ? `${cleanFile(f.file)}${f.lines ? `:${f.lines}` : ''}` : '')

// Append-only like the footer: a format change ships suggested-fix-v2 and the strip keeps recognising every earlier version.
export const SUGGESTED_FIX_MARKER = 'suggested-fix-v1'
export const SUGGESTED_FIX_LABEL = '**Suggested fix:**'

export function renderFixBlock(code: string, fence: string): string {
  return `\n\n${SUGGESTED_FIX_LABEL}\n\n${fence}${SUGGESTED_FIX_MARKER}\n${code}\n${fence}`
}

// A provider that skips the schema can send a number or null, so every field goes through here before it is cleaned.
export const asText = (v: unknown): string => (typeof v === 'string' ? v : v === null || v === undefined ? '' : String(v))

// Both id reuse and thread matching compare this form, so it must be a fixed point of parse(render()).
export const canonTitle = (t: string): string => sanitizeTitle(t.replace(/\u200b/g, '').replace(/\s+/g, ' ').replace(/ ·(?= )/g, '')) || TITLELESS

const LINES_OK = /^(0|[1-9][0-9]*)(-(0|[1-9][0-9]*))?$/
// Same min..max collapse as the inline engine's rangeString, kept here because this file may import nothing heavy.
const spanOf = (t: string): string => {
  const nums = t.match(/\d+/g)?.map(Number).filter(n => n > 0) ?? []
  if (!nums.length) return ''
  const lo = Math.min(...nums)
  const hi = Math.max(...nums)
  return hi > lo ? `${lo}-${hi}` : String(lo)
}

// One pass leaves " · · " as " · ", so the classic path repeats until it stops changing and a re-render keeps its bytes.
const settle = (p: string): string => { for (let q = p.replace(/\s·\s/g, ' '); q !== p; q = p.replace(/\s·\s/g, ' ')) p = q; return p }

export function classicLoc(file: unknown, lines: unknown): string {
  let path = settle(cleanFile(asText(file)))
  let at = oneLine(asText(lines))
  if (!LINES_OK.test(at)) at = spanOf(at)
  if (!at) {
    const m = /^(.+?):([0-9]+(?:-[0-9]+)?)$/.exec(path)
    // Same normalisation as the lines field, so one location has one spelling whichever field carried it.
    if (m) { path = m[1]; at = LINES_OK.test(m[2]) ? m[2] : spanOf(m[2]) }
  }
  return path ? `${path}${at ? `:${at}` : ''}` : ''
}

// One line, and no run that could open a fence: a column-0 body line could forge a header and an indented fence is read differently by each viewer.
export const flatBody = (t: string): string => oneLine(t).replace(/[`~]{3,}/g, '`')

let legacy = false
export const useLegacyFindingFormat = (): void => { legacy = true }
export const isLegacyFindingFormat = (): boolean => legacy

export type FindingInput = RenderedFinding & { id?: string; tag?: string }
export type FindingLayout =
  | { kind: 'list'; markup?: Markup }
  | { kind: 'thread'; was?: string }
  | { kind: 'block'; markup: Markup; meta?: string }
  | { kind: 'compact'; meta: string; clean: (t: string) => string; details: boolean }

export interface FindingRenderer { render(f: FindingInput, l: FindingLayout): string }

export class MarkdownFindingRenderer implements FindingRenderer {
  render(f: FindingInput, l: FindingLayout): string {
    switch (l.kind) {
      case 'list': {
        const loc = f.file ? ` (\`${f.file}${f.lines ? `:${f.lines}` : ''}\`)` : ''
        const text = (v: unknown): string => (l.markup ? l.markup.text(String(v)) : `${v}`)
        return `- ${f.tag ?? ''}**${text(f.severity)} – ${text(f.title)}**${loc}\n  ${text(f.body)}`
      }
      case 'block': {
        if (!f.id) throw new Error('block layout needs a finding id')
        const loc = classicLoc(f.file, f.lines)
        const where = [loc ? l.markup.code(loc) : '', l.meta ?? ''].filter(Boolean).join(' · ')
        const head = `${l.markup.heading(4, `${f.id} · ${asText(f.severity)} – ${l.markup.text(canonTitle(asText(f.title)))}`)}${where ? `\n${where}` : ''}`
        const body = flatBody(asText(f.body))
        return body ? `${head}\n\n  ${l.markup.text(body)}` : head
      }
      case 'thread':
        return `**${f.severity} – ${sanitizeTitle(f.title)}**${l.was ? ` (was ${l.was}, dismissed)` : ''}\n\n${f.body}`
      case 'compact': {
        if (!f.id) throw new Error('compact layout needs a finding id')
        const where = f.file ? `\`${locText(f)}\` · ` : ''
        const head = `#### ${f.id} · ${f.severity} – ${l.clean(rowTitle(f.title))}\n${where}${l.meta}`
        const text = l.details && f.body ? l.clean(cleanBody(f.body)) : ''
        return text ? `${head}\n\n  ${text}` : head
      }
    }
  }
}

export const findingRenderer: FindingRenderer = new MarkdownFindingRenderer()
