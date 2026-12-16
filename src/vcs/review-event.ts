export interface ParsedEvent { n: number; c7: string }

const AZURE_CAP = 1000
const BITBUCKET_RE = /^\*\*AI review ([1-9][0-9]{0,5})\*\* · (?:\[([0-9a-f]{7})\]\([^)\s]+\)|([0-9a-f]{7})) · \S.*$/
const AZURE_RE = /^AI review ([1-9][0-9]{0,5}) · ([0-9a-f]{7}) · \S.*$/

export const AZURE_EVENT_KEYS = { summary: 'AiReviewSummary', number: 'AiReviewNumber', commit: 'AiReviewCommit' } as const

export function bitbucketEventText(e: { n: number; head: string; parts: string }, commitUrl: string): string {
  return `**AI review ${e.n}** · [${e.head.slice(0, 7)}](${commitUrl}) · ${e.parts}`
}

export function azureEventText(e: { n: number; head: string; parts: string; summary: { url: string } }): string {
  const base = `AI review ${e.n} · ${e.head.slice(0, 7)} · ${e.parts}`
  const full = `${base} · details: ${e.summary.url}`
  return full.length > AZURE_CAP ? base : full
}

export function parseEventText(body: string): ParsedEvent | null {
  const text = body.trimEnd()
  if (text.includes('\n')) return null
  const bb = BITBUCKET_RE.exec(text)
  if (bb) return { n: Number(bb[1]), c7: bb[2] ?? bb[3] }
  const az = AZURE_RE.exec(text)
  return az ? { n: Number(az[1]), c7: az[2] } : null
}

export function sameEvent(p: ParsedEvent | null, e: { n: number; head: string }): boolean {
  return p !== null && p.n === e.n && p.c7 === e.head.slice(0, 7)
}
