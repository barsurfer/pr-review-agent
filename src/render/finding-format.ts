import { BlockFormat } from './finding-parser.js'
import { LegacyFormat } from './legacy-format.js'
import type { ParsedBlock } from './finding-parser.js'
import type { Severity } from '../inline/types.js'

export interface RootHead { severity: Severity; title: string; was?: string; gist: string; block?: true }
export interface FindingFormat {
  hasFindings(body: string): boolean
  classic(body: string): ParsedBlock[]
  root(body: string): RootHead
}

export const FINDINGS_WINDOW = /^### Findings[ \t]*$/

const firstLine = (text: string): string => (text.replace(/\u200b/g, '').split(/\r\n|\r|\n/, 1)[0] ?? '').trimEnd()

// The first non-blank line under the first column-0 heading decides, so one comment never mixes the two formats.
export function classicWindow(lines: readonly string[]): number {
  // Model prose can quote a Findings heading inside a fence, and that copy must not decide the format.
  let fence: string | undefined
  const at = lines.findIndex(l => {
    const m = /^[ \t]*(`{3,}|~{3,})/.exec(l)
    if (m && fence === undefined) { fence = m[1]; return false }
    if (m && fence !== undefined) { if (m[1][0] === fence[0] && m[1].length >= fence.length) fence = undefined; return false }
    return fence === undefined && FINDINGS_WINDOW.test(l)
  })
  if (at < 0) return -1
  let i = at + 1
  while (i < lines.length && lines[i].trim() === '') i++
  return i
}

export function formatOf(kind: 'classic' | 'root', text: string): FindingFormat {
  if (kind === 'root') return BlockFormat.isHeader(firstLine(text)) ? BlockFormat : LegacyFormat
  const lines = text.replace(/\u200b/g, '').split(/\r\n|\r|\n/)
  const start = classicWindow(lines)
  return start >= 0 && start < lines.length && BlockFormat.isHeader(lines[start].trimEnd()) ? BlockFormat : LegacyFormat
}

export const hadFindings = (body: string): boolean => BlockFormat.hasFindings(body) || LegacyFormat.hasFindings(body)
