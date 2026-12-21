// Leaf: suggested-fix reads the fix label and marker at load, so importing any module that imports this one would hit a TDZ error.
import { sanitizeTitle } from '../inline/rows.js'
import type { RenderedFinding } from '../review/formatter.js'

export const TITLELESS = '(title not recorded)'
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
const cleanFile = (f: string): string => oneLine(f).replace(/`/g, "'").replace(/\s·\s/g, ' ')
export const rowTitle = (t: string | undefined): string => sanitizeTitle(t ?? TITLELESS).replace(/\s·\s/g, ' ')

export const locText = (f: { file?: string; lines?: string }): string => (f.file ? `${cleanFile(f.file)}${f.lines ? `:${f.lines}` : ''}` : '')

export const defangHtml = (t: string): string => t.replace(/<(?=[A-Za-z/!?])/g, '<\u200b')

// Append-only like the footer: a format change ships suggested-fix-v2 and the strip keeps recognising every earlier version.
export const SUGGESTED_FIX_MARKER = 'suggested-fix-v1'
export const SUGGESTED_FIX_LABEL = '**Suggested fix:**'

export function renderFixBlock(code: string, fence: string): string {
  return `\n\n${SUGGESTED_FIX_LABEL}\n\n${fence}${SUGGESTED_FIX_MARKER}\n${code}\n${fence}`
}

export type FindingInput = RenderedFinding & { id?: string; tag?: string }
export type FindingLayout =
  | { kind: 'list' }
  | { kind: 'thread'; was?: string }
  | { kind: 'compact'; meta: string; clean: (t: string) => string; details: boolean }

export interface FindingRenderer { render(f: FindingInput, l: FindingLayout): string }

export class MarkdownFindingRenderer implements FindingRenderer {
  render(f: FindingInput, l: FindingLayout): string {
    switch (l.kind) {
      case 'list': {
        const loc = f.file ? ` (\`${f.file}${f.lines ? `:${f.lines}` : ''}\`)` : ''
        return `- ${f.tag ?? ''}**${f.severity} – ${f.title}**${loc}\n  ${f.body}`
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
