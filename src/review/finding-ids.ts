import { formatOf } from '../render/finding-format.js'
import { asText, canonTitle, classicLoc } from '../render/finding-renderer.js'
import { normTitle } from './findings-output.js'
import type { RenderedFinding } from './formatter.js'

export const MAX_FINDING_K = 999_999
const PLAIN_LOC_RE = /^(.+?)(?::[0-9]+(?:-[0-9]+)?)?$/

const keyOf = (path: string, title: string): string => JSON.stringify([path, normTitle(canonTitle(title))])
const pathOf = (loc: string): string => (loc ? PLAIN_LOC_RE.exec(loc)![1] : '')

export interface PreviousReview { body: string; createdOn?: string; id?: string }
export interface IdPlan { ids: string[]; fresh: string[]; reused: string[] }

// An id names one finding per PR: a finding keeps an earlier id only on an exact path and normalised-title match, and the newest review decides what an id means.
export function allocateIds(findings: readonly Pick<RenderedFinding, 'title' | 'file' | 'lines'>[], order: readonly number[], previous: readonly PreviousReview[]): IdPlan | null {
  const earlier = new Map<string, { k: number; key: string }>()
  let max = 0
  // Adapters list comments in their own order, so recency comes from the timestamp, then the comment id as a string (Azure ids like 5:1 are not numbers), then the given order.
  const oldestFirst = previous.map((r, n) => ({ r, n })).sort((a, b) => (Date.parse(a.r.createdOn ?? '') || 0) - (Date.parse(b.r.createdOn ?? '') || 0) || (a.r.createdOn ?? '').localeCompare(b.r.createdOn ?? '') || (a.r.id ?? '') .localeCompare(b.r.id ?? '') || a.n - b.n).map(x => x.r)
  for (const review of oldestFirst) {
    for (const b of formatOf('classic', review.body).classic(review.body)) {
      const k = Number(b.finding.id.slice(1))
      max = Math.max(max, k)
      earlier.set(b.finding.id, { k, key: keyOf(b.finding.locations[0]?.path ?? '', b.finding.title) })
    }
  }
  const byKey = new Map<string, Array<{ id: string; k: number }>>()
  for (const [id, e] of earlier) byKey.set(e.key, [...(byKey.get(e.key) ?? []), { id, k: e.k }].sort((a, b) => a.k - b.k))
  const used = new Set<string>()
  const ids: string[] = new Array(findings.length)
  const fresh: string[] = []
  const reused: string[] = []
  let next = max + 1
  for (const i of order) {
    const f = findings[i]
    const key = keyOf(pathOf(classicLoc(f.file, f.lines)), asText(f.title))
    const hit = byKey.get(key)?.find(c => !used.has(c.id))
    if (hit) { used.add(hit.id); ids[i] = hit.id; reused.push(hit.id); continue }
    if (next > MAX_FINDING_K) return null
    ids[i] = `F${next}`
    fresh.push(ids[i])
    next++
  }
  return { ids, fresh, reused }
}

export function describeIds(p: IdPlan): string {
  const range = p.fresh.length ? (p.fresh.length === 1 ? p.fresh[0] : `${p.fresh[0]}-${p.fresh[p.fresh.length - 1]}`) : ''
  const reused = p.reused.length ? `(${p.reused.length} reused: ${[...p.reused].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1))).join(', ')})` : ''
  return `Finding ids: ${[range, reused].filter(Boolean).join(' ')}`
}
