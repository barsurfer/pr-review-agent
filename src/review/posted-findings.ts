import { isBlockSeverity, isLegacyFindingFormat, findingRenderer } from '../render/finding-renderer.js'
import { MARKDOWN, type Markup } from '../render/markup.js'
import { renderFinding, type PostedOpts, type RenderedFinding } from './formatter.js'
import { fencesSelfContained, severityPermutation } from './posted-order.js'
import { formatOf } from '../render/finding-format.js'
import { BlockFormat } from '../render/finding-parser.js'
import { allocateIds, describeIds, type PreviousReview } from './finding-ids.js'

export type FormatFallback = 'not_found' | 'changed' | 'head_fence' | 'off_enum' | 'id_overflow'

export interface PostedFindings { text: string; order?: readonly number[]; posted?: PostedOpts; fallback?: FormatFallback }

interface Input {
  base: { text: string; order?: readonly number[] }
  plain?: string
  findings: readonly RenderedFinding[]
  render: (order: readonly number[] | undefined, posted?: PostedOpts) => string
  markup: Markup
  previous: readonly PreviousReview[]
}

const locate = (text: string, list: string): { head: string; tail: string } | undefined => {
  const at = text.indexOf(list)
  return at < 0 ? undefined : { head: text.slice(0, at), tail: text.slice(at + list.length) }
}

// The blocks replace the list only when the whole text re-renders to head + blocks + tail, so a cleanup edit anywhere keeps today's text.
export function postFindings(a: Input): PostedFindings {
  const { base, findings, markup } = a
  const keep: PostedFindings = { text: base.text, ...(base.order ? { order: base.order } : {}) }
  if (isLegacyFindingFormat() || findings.length === 0) return keep

  const legacyOrder = base.order ?? findings.map((_, i) => i)
  const located = locate(base.text, legacyOrder.map(i => renderFinding(findings[i])).join('\n\n'))

  const fall = (reason: FormatFallback, escape = reason !== 'not_found' && reason !== 'changed'): PostedFindings => {
    let final = reason
    // Boundaries are only reliable when the list was found and the render proves the escaped text, so otherwise the raw text stands and says why.
    if (markup !== MARKDOWN && escape) {
      if (!located) final = 'not_found'
      else {
        const text = located.head + legacyOrder.map(i => renderFinding(findings[i], '', '', markup)).join('\n\n') + located.tail
        if (a.render(base.order, { markup }) === text) {
          console.log(`  Posted format: legacy (${reason})`)
          return { text, ...(base.order ? { order: base.order } : {}), posted: { markup }, fallback: reason }
        }
        final = 'changed'
      }
    }
    console.log(`  Posted format: legacy (${final})`)
    return { ...keep, fallback: final }
  }

  if (!findings.every(f => isBlockSeverity(f.severity))) return fall('off_enum')
  // Blocks flatten their bodies, so their order never depends on the fence rule that may have kept the legacy list unsorted.
  const perm = severityPermutation(findings)
  const order = perm.every((from, to) => from === to) ? undefined : perm
  const blockOrder = order ?? findings.map((_, i) => i)
  const original = locate(a.plain ?? base.text, findings.map(f => renderFinding(f)).join('\n\n'))
  if (!original) return fall('not_found')
  if (!fencesSelfContained(original.head)) return fall('head_fence')
  const plan = allocateIds(findings, blockOrder, a.previous)
  if (!plan) return fall('id_overflow')
  const posted: PostedOpts = { ids: plan.ids, markup }
  const blocks = blockOrder.map(i => findingRenderer.render({ id: plan.ids[i], severity: findings[i].severity, title: findings[i].title, file: findings[i].file, lines: findings[i].lines, body: findings[i].body }, { kind: 'block', markup })).join('\n\n')
  const text = a.render(order, posted)
  if (text !== original.head + blocks + original.tail) return fall('changed')
  // A reader that cannot see exactly these ids would reissue them, so the planned ids must read back from the final text.
  const read = formatOf('classic', text) === BlockFormat ? BlockFormat.classic(text).map(b => b.finding.id) : []
  if (read.join() !== blockOrder.map(i => plan.ids[i]).join()) return fall('changed', true)
  console.log(`  ${describeIds(plan)}`)
  return { text, ...(order ? { order } : {}), posted }
}
