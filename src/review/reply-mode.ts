export type ReplyMode = 'on' | 'mention' | 'off'
export type ReplyView = 'classic' | 'threads' | 'compact'

export function parseReplyMode(value: string): ReplyMode | undefined {
  const v = value.trim().toLowerCase()
  if (v === '') return undefined
  if (v === 'on' || v === 'mention' || v === 'off') return v
  console.warn(`REPLY_MODE=${value.trim().slice(0, 64)} is not on, mention or off - using the default`)
  return undefined
}

// Compact answers only to mentions today, so its unset default stays `mention`.
export function replyModeFor(view: ReplyView, configured: ReplyMode | undefined): ReplyMode {
  return configured ?? (view === 'compact' ? 'mention' : 'on')
}
