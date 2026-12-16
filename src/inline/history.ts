import { config } from '../config.js'
import type { MarkedThread, VCSAdapter } from '../vcs/adapter.js'
import { parseEventText } from '../vcs/review-event.js'

export function historyMode(adapter: VCSAdapter): { mode: 'footer' | 'events'; unsupported?: true } {
  if (config.review.compactHistory !== 'events') return { mode: 'footer' }
  if (typeof adapter.postReviewEvent === 'function') return { mode: 'events' }
  console.warn('COMPACT_HISTORY=events is not supported by this VCS - keeping the history in the summary')
  return { mode: 'footer', unsupported: true }
}

// History events announce a review; no reply rule reads one, and a reply to one is a reply to the summary.
export function dropEvents(t: MarkedThread, isAgent: (ids: readonly string[]) => boolean): MarkedThread {
  const events = new Set(t.comments.filter(c => c.parentId === t.root.id && isAgent(c.authorIds) && parseEventText(c.body) !== null).map(c => c.id))
  if (events.size === 0) return t
  return { ...t, comments: t.comments.filter(c => !events.has(c.id)).map(c => (c.parentId && events.has(c.parentId) ? { ...c, parentId: t.root.id } : c)) }
}
