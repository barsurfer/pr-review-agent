import { config } from '../../config.js'
import { hasReplyFooter } from '../formatter.js'
import type { ReviewContext } from '../types.js'
import type { CommentReply } from '../../vcs/adapter.js'
import { mentionVerdict, identityLine, logMention, logMentionSummary, hasMentionShapedId, type MentionObservation } from '../../vcs/mention-filter.js'
import { replyModeFor } from '../reply-mode.js'

// Supersede boundary: the latest review that isn't human-resolved (a resolved review is dismissed, so it must not bury an unanswered reply); falls back to the last review when all are resolved.
export function supersedeBoundary<T extends { resolved?: boolean }>(reviews: T[]): T | undefined {
  const unresolved = reviews.filter(r => !r.resolved)
  const pool = unresolved.length > 0 ? unresolved : reviews
  return pool[pool.length - 1]
}

// Reply flow only answers questions put to the agent. When enabled, drop replies a dev @-directed
// solely at someone else. Fail-safe: config off, no adapter capability, or any error keeps all.
export async function dropRepliesDirectedElsewhere(ctx: ReviewContext, replies: CommentReply[]): Promise<CommentReply[]> {
  if (!config.reply.skipDirectedElsewhere || !ctx.adapter.filterAddressedToAgent || replies.length === 0) return replies
  try {
    const kept = await ctx.adapter.filterAddressedToAgent(replies, new Set())
    const dropped = replies.length - kept.length
    if (dropped > 0) console.log(`  Skipped ${dropped} reply(s) @-directed at someone else`)
    return kept
  } catch (err: unknown) {
    console.warn(`  Directed-reply filter failed (${(err as Error).message}) — keeping all replies`)
    return replies
  }
}

// Nested human-to-human discussion stays reviewer context; answering it would spend the reply budget on chatter.
export function questionsForAgent(ctx: ReviewContext, replies: CommentReply[]): CommentReply[] {
  const mode = replyModeFor('classic', config.reply.mode)
  ctx.replyContext = undefined
  if (mode === 'off') return []
  if (mode === 'on') {
    const questions = replies.filter(r => !r.contextOnly)
    if (questions.length < replies.length) console.log(`  Skipped ${replies.length - questions.length} nested reply(s) to a human that don't @-mention the agent`)
    return questions
  }
  if (replies.length === 0) return []
  const warnOnce = (key: string, text: string): void => {
    if (!(ctx.replyModeWarned ??= new Set()).has(key)) console.warn(`  ${text}`)
    ctx.replyModeWarned.add(key)
  }
  if (!ctx.adapter.replyAgentIdentity) {
    ctx.replyIdentityIssue = 'unsupported'
    warnOnce('unsupported', `REPLY_MODE=mention is not supported for ${config.vcsProvider} classic replies yet - not answering this run`)
    return []
  }
  const who = ctx.adapter.replyAgentIdentity()
  if (!who) {
    ctx.replyIdentityIssue = 'unknown'
    warnOnce('unknown', 'REPLY_MODE=mention: the agent identity is unknown - not answering this run')
    return []
  }
  const syntax = ctx.adapter.mentionedIds ? (b: string) => ctx.adapter.mentionedIds!(b) : undefined
  if (who.ids.length > 0 && !syntax && !hasMentionShapedId(who.ids)) {
    warnOnce('shape', 'Classic replies: none of the agent ids looks like a mention id (24 hex or NNN:uuid); only a plain-text @name can address the agent')
  }
  const ids = new Set(who.ids)
  const names = new Set(who.names)
  logMention(identityLine(who.ids, who.names, config.review.inlineAgentAccountId ? 'AGENT_ACCOUNT_ID' : 'agent comment authors'))
  const observed: MentionObservation[] = []
  const questions = replies.filter(r => {
    const verdict = mentionVerdict(r.body, ids, names, syntax)
    observed.push({ scope: `classic reply to ${r.parentId}`, commentId: r.id, seq: 0, createdOn: r.createdOn, authorIds: r.authorId ? [r.authorId] : [], verdict })
    return verdict.matched
  })
  logMentionSummary(observed)
  const rest = replies.filter(r => !questions.includes(r))
  if (rest.length > 0) {
    console.log(`  Skipped ${rest.length} reply(s) that don't @-mention the agent (REPLY_MODE=mention)`)
    ctx.replyContext = rest
  }
  return questions
}

export const agentRepliesAfter = (replies: CommentReply[], after: string): number => replies.filter(r => hasReplyFooter(r.body) && r.createdOn > after).length
