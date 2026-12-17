import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// loadPrompt imports config, which requires ANTHROPIC_API_KEY at load.
vi.hoisted(() => { process.env.ANTHROPIC_API_KEY ??= 'test-key' })

import { BitbucketAdapter } from '../bitbucket.js'
import { buildReviewFooter, buildReplyFooter } from '../../review/formatter.js'
import { loadPrompt } from '../../prompt/loader.js'
import { config } from '../../config.js'
import type { PRInfo } from '../adapter.js'

// ---------------------------------------------------------------------------
// Agent comment detection against a realistic PR thread.
// If detection breaks, the agent stops recognizing its own comments:
// dedup fails (re-review on every trigger) and the reply flow can answer
// its own replies — both are loop conditions. These tests pin the wiring
// using the REAL footer builders.
// ---------------------------------------------------------------------------

const { clientMock } = vi.hoisted(() => ({
  clientMock: { get: vi.fn(), post: vi.fn() },
}))

vi.mock('axios', () => ({
  default: {
    create: vi.fn(() => clientMock),
    get: vi.fn(),
    isAxiosError: vi.fn(() => false),
  },
}))

function comment(id: number, body: string, createdOn: string, author = 'Dev One', parentId?: number) {
  return {
    id,
    parent: parentId ? { id: parentId } : undefined,
    content: { raw: body },
    user: { display_name: author },
    created_on: createdOn,
  }
}

const REVIEW_BODY = '### Summary\nAll good.' + buildReviewFooter('bot@co.com', 'claude-haiku-4-5-20251001', 'repo', 1, 'aabbcc112233', '919a10b')
const AGENT_REPLY_BODY = 'Because the null path is unguarded.' + buildReplyFooter('bot@co.com', 'claude-haiku-4-5-20251001')

function makeAdapter(): BitbucketAdapter {
  const adapter = new BitbucketAdapter('https://api.bitbucket.org/2.0', 'ws', 'bot@co.com', 'token')
  adapter.setRepoSlug('repo')
  return adapter
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('getPreviousReviewComments — agent review detection', () => {
  it('returns only comments carrying the real agent footer', async () => {
    clientMock.get.mockResolvedValue({
      data: {
        values: [
          comment(1, REVIEW_BODY, '2026-07-01T10:00:00Z', 'Review Bot'),
          comment(2, 'Reviewed by me, LGTM', '2026-07-01T11:00:00Z'),
          comment(3, 'Please split this PR', '2026-07-01T11:05:00Z'),
          comment(4, AGENT_REPLY_BODY, '2026-07-01T12:00:00Z', 'Review Bot', 1),
        ],
      },
    })

    const reviews = await makeAdapter().getPreviousReviewComments('100')

    expect(reviews.map(r => r.id)).toEqual(['1'])
  })

  it('ignores deleted comments (tombstones)', async () => {
    clientMock.get.mockResolvedValue({
      data: {
        values: [
          comment(1, REVIEW_BODY, '2026-07-01T10:00:00Z', 'Review Bot'),
          { ...comment(2, REVIEW_BODY, '2026-07-01T11:00:00Z', 'Review Bot'), deleted: true },
        ],
      },
    })

    const reviews = await makeAdapter().getPreviousReviewComments('100')

    expect(reviews.map(r => r.id)).toEqual(['1'])
  })
})

describe('getPreviousReviewComments — resolved flag', () => {
  it('marks a review resolved only when Bitbucket reports a non-null resolution', async () => {
    clientMock.get.mockResolvedValue({
      data: {
        values: [
          { ...comment(1, REVIEW_BODY, '2026-07-01T10:00:00Z', 'Review Bot'), resolution: { type: 'comment_resolution', user: { display_name: 'Dev One' }, created_on: '2026-07-01T15:00:00Z' } },
          { ...comment(2, REVIEW_BODY, '2026-07-01T11:00:00Z', 'Review Bot'), resolution: null },
          // Older payloads omit the field entirely — must read as unresolved, not resolved
          comment(3, REVIEW_BODY, '2026-07-01T12:00:00Z', 'Review Bot'),
        ],
      },
    })

    const reviews = await makeAdapter().getPreviousReviewComments('100')

    expect(reviews.map(r => [r.id, r.resolved])).toEqual([['1', true], ['2', false], ['3', false]])
  })
})

describe('getRepliesToReviewComments — no self-reply loops', () => {
  const thread = [
    comment(1, REVIEW_BODY, '2026-07-01T10:00:00Z', 'Review Bot'),
    comment(3, 'Why is this HIGH severity?', '2026-07-01T11:00:00Z', 'Dev One', 1),
    comment(4, AGENT_REPLY_BODY, '2026-07-01T12:00:00Z', 'Review Bot', 1),
  ]

  it('never returns the agent own reply as unanswered', async () => {
    clientMock.get.mockResolvedValue({ data: { values: thread } })

    const { replies, agentReplyCount } = await makeAdapter().getRepliesToReviewComments('100', ['1'])

    expect(agentReplyCount).toBe(1)
    expect(replies).toEqual([])
  })

  it('returns only human replies newer than the latest agent reply', async () => {
    clientMock.get.mockResolvedValue({
      data: { values: [...thread, comment(5, 'One more question', '2026-07-01T13:00:00Z', 'Dev One', 4)] },
    })

    const { replies } = await makeAdapter().getRepliesToReviewComments('100', ['1'])

    expect(replies.map(r => r.id)).toEqual(['5'])
  })

  it('returns unanswered human replies when the agent has not replied yet', async () => {
    clientMock.get.mockResolvedValue({ data: { values: [thread[0], thread[1]] } })

    const { replies, agentReplyCount } = await makeAdapter().getRepliesToReviewComments('100', ['1'])

    expect(agentReplyCount).toBe(0)
    expect(replies.map(r => r.id)).toEqual(['3'])
  })

  it('ignores a deleted agent-reply tombstone, so the human reply stays unanswered (PR 82 case)', async () => {
    clientMock.get.mockResolvedValue({
      data: {
        values: [
          thread[0],
          thread[1],
          { ...comment(4, '', '2026-07-01T12:00:00Z', 'Review Bot', 1), deleted: true },
        ],
      },
    })

    const { replies, agentReplyCount } = await makeAdapter().getRepliesToReviewComments('100', ['1'])

    expect(agentReplyCount).toBe(0)
    expect(replies.map(r => r.id)).toEqual(['3'])
  })

  it('includeAnswered returns the full discussion with agent replies labeled', async () => {
    clientMock.get.mockResolvedValue({ data: { values: thread } })

    const { replies } = await makeAdapter().getRepliesToReviewComments('100', ['1'], true)

    expect(replies.map(r => r.author)).toEqual(['Dev One', 'Agent (prior reply)'])
  })
})

// ---------------------------------------------------------------------------
// filterAddressedToAgent — skip replies @-directed at someone else.
// IDs mirror live PR 82: agent "HeyTech" is NNN:uuid; Fernando (a dev) is legacy 24-hex.
// ---------------------------------------------------------------------------

const AGENT_ID = '712020:1257b717-eb9e-4c24-905e-59185f811af3'
const AGENT_UUID = '{1886cb80-0000-0000-0000-000000000000}'
const FERNANDO = '5cf55f9a3fa1890e7f16e51f'

function richComment(id: number, body: string, createdOn: string, user: any, parentId?: number) {
  return { id, parent: parentId ? { id: parentId } : undefined, content: { raw: body }, user, created_on: createdOn }
}

const agentUser = { account_id: AGENT_ID, uuid: AGENT_UUID, display_name: 'HeyTech', nickname: 'HeyTech' }
const devUser = { account_id: FERNANDO, uuid: '{2222cb80-0000-0000-0000-000000000000}', display_name: 'Fernando' }

describe('filterAddressedToAgent — directed-elsewhere drop rule', () => {
  it('drops a reply @-directed at a dev, keeps one @-directed at the agent (PR 82 fixture)', async () => {
    clientMock.get.mockResolvedValue({
      data: { values: [
        richComment(1, REVIEW_BODY, '2026-07-01T10:00:00Z', agentUser),
        richComment(2, `@{${FERNANDO}} Hey, there's no need to point out the fixes`, '2026-07-01T11:00:00Z', devUser, 1),
        richComment(3, `@{${AGENT_ID}} why is this HIGH?`, '2026-07-01T11:30:00Z', devUser, 1),
      ] },
    })
    const adapter = makeAdapter()
    const { replies } = await adapter.getRepliesToReviewComments('100', ['1'])

    const kept = await adapter.filterAddressedToAgent!(replies, new Set())

    expect(kept.map(r => r.id)).toEqual(['3'])
  })

  it('masks the account id in the directed-elsewhere log', async () => {
    clientMock.get.mockResolvedValue({
      data: { values: [
        richComment(1, REVIEW_BODY, '2026-07-01T10:00:00Z', agentUser),
        richComment(2, '@{5B0A1C2D3E4F5A6B7C8D9E0F} can you check this?', '2026-07-01T11:00:00Z', devUser, 1),
      ] },
    })
    const adapter = makeAdapter()
    const { replies } = await adapter.getRepliesToReviewComments('100', ['1'])
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    await adapter.filterAddressedToAgent!(replies, new Set())
    const out = log.mock.calls.map(c => c.join(' ')).join('\n')
    log.mockRestore()
    expect(out).toContain('5b0a…9e0f')
    expect(out).not.toContain('5B0A1C2D3E4F5A6B7C8D9E0F')
    expect(out).not.toContain('5b0a1c2d3e4f5a6b7c8d9e0f')
  })

  it('derives the agent id-set from account_id AND uuid of agent-authored comments', async () => {
    clientMock.get.mockResolvedValue({
      data: { values: [
        richComment(1, REVIEW_BODY, '2026-07-01T10:00:00Z', agentUser),
        // addresses the agent by its bare uuid (brace-stripped on both sides)
        richComment(2, `@{1886cb80-0000-0000-0000-000000000000} explain`, '2026-07-01T11:00:00Z', devUser, 1),
      ] },
    })
    const adapter = makeAdapter()
    const { replies } = await adapter.getRepliesToReviewComments('100', ['1'])

    const kept = await adapter.filterAddressedToAgent!(replies, new Set())

    expect(kept.map(r => r.id)).toEqual(['2'])
  })

  it('preserves order of the kept subset', async () => {
    clientMock.get.mockResolvedValue({
      data: { values: [
        richComment(1, REVIEW_BODY, '2026-07-01T10:00:00Z', agentUser),
        richComment(2, `@{${AGENT_ID}} a`, '2026-07-01T11:00:00Z', devUser, 1),
        richComment(3, `@{${FERNANDO}} drop me`, '2026-07-01T11:30:00Z', devUser, 1),
        richComment(4, 'plain question', '2026-07-01T12:00:00Z', devUser, 1),
      ] },
    })
    const adapter = makeAdapter()
    const { replies } = await adapter.getRepliesToReviewComments('100', ['1'])

    const kept = await adapter.filterAddressedToAgent!(replies, new Set())

    expect(kept.map(r => r.id)).toEqual(['2', '4'])
  })

  it('keeps all replies and warns when the agent id-set cannot be derived', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    // No account_id/uuid on the review author → empty derived set.
    clientMock.get.mockResolvedValue({
      data: { values: [
        richComment(1, REVIEW_BODY, '2026-07-01T10:00:00Z', { display_name: 'HeyTech' }),
        richComment(2, `@{${FERNANDO}} take this`, '2026-07-01T11:00:00Z', { display_name: 'Fernando' }, 1),
      ] },
    })
    const adapter = makeAdapter()
    const { replies } = await adapter.getRepliesToReviewComments('100', ['1'])

    const kept = await adapter.filterAddressedToAgent!(replies, new Set())

    expect(kept.map(r => r.id)).toEqual(['2'])
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})

describe('getRepliesToReviewComments — authorId', () => {
  const withUser = (user: object) =>
    ({ id: 2, parent: { id: 1 }, content: { raw: 'q' }, user, created_on: '2026-07-01T11:00:00Z' })
  const fetchReply = async (user: object) => {
    clientMock.get.mockResolvedValue({ data: { values: [comment(1, REVIEW_BODY, '2026-07-01T10:00:00Z', 'Review Bot'), withUser(user)] } })
    return (await makeAdapter().getRepliesToReviewComments('100', ['1'])).replies[0]
  }

  it('uses user.uuid, falling back to user.account_id', async () => {
    expect((await fetchReply({ display_name: 'Ann', uuid: '{u-1}', account_id: 'acc-1' })).authorId).toBe('{u-1}')
    expect((await fetchReply({ display_name: 'Ann', account_id: 'acc-1' })).authorId).toBe('acc-1')
  })

  it('leaves authorId absent when the payload has neither', async () => {
    const reply = await fetchReply({ display_name: 'Ann' })
    expect('authorId' in reply).toBe(false)
    expect(reply.author).toBe('Ann')
  })
})

// Live PR 9099 thread: the bot's review, Fernando @-ing the PR author, a dev @-ing Fernando, the same dev @-ing the bot.
const PR_AUTHOR_ID = '557058:00000000-0000-4000-8000-0000000000aa'
const DEV_B_ID = '557058:00000000-0000-4000-8000-0000000000bb'
const devB = { account_id: DEV_B_ID, uuid: '{3333cb80-0000-0000-0000-000000000000}', display_name: 'Dev B' }
const reportedThread = () => [
  richComment(901359884, REVIEW_BODY, '2026-11-12T20:26:37.646496+00:00', agentUser),
  richComment(901796414, `@{${PR_AUTHOR_ID}} is this covered by the e2e suite?`, '2026-11-13T12:27:34.015078+00:00', devUser, 901359884),
  richComment(901876223, `@{${FERNANDO}} yes, the attachment tests cover it`, '2026-11-13T14:10:02.118001+00:00', devB, 901796414),
  richComment(901878728, `@{${AGENT_ID}} does our comments thread makes sense? `, '2026-11-13T14:14:33.208848+00:00', devB, 901876223),
]
const idsAndParents = (replies: { id: string; parentId: string }[]) => replies.map(r => [r.id, r.parentId])

// A straight chain under review 1: comment k+1 replies to comment k, one minute apart.
function humanChain(depth: number) {
  const out = [comment(1, REVIEW_BODY, '2026-07-01T10:00:00Z', 'Review Bot')]
  for (let k = 2; k <= depth + 1; k++) out.push(comment(k, `q${k}`, `2026-07-01T11:0${k}:00Z`, 'Dev One', k - 1))
  return out
}

describe('getRepliesToReviewComments — the whole thread under a review', () => {
  it('returns every reply of the reported thread, each with its direct parent', async () => {
    clientMock.get.mockResolvedValue({ data: { values: reportedThread() } })

    const { replies, agentReplyCount } = await makeAdapter().getRepliesToReviewComments('100', ['901359884'])

    expect(agentReplyCount).toBe(0)
    expect(idsAndParents(replies)).toEqual([
      ['901796414', '901359884'],
      ['901876223', '901796414'],
      ['901878728', '901876223'],
    ])
  })

  it('directed-reply filter keeps only the question put to the bot, with its parent as the answer target', async () => {
    clientMock.get.mockResolvedValue({ data: { values: reportedThread() } })
    const adapter = makeAdapter()
    const { replies } = await adapter.getRepliesToReviewComments('100', ['901359884'])

    const kept = await adapter.filterAddressedToAgent!(replies, new Set())

    expect(idsAndParents(kept)).toEqual([['901878728', '901876223']])
  })

  it('an answer posted under the question parent answers the whole thread, so the next run finds nothing', async () => {
    const answer = richComment(901880001, AGENT_REPLY_BODY, '2026-11-13T14:16:00.000000+00:00', agentUser, 901876223)
    clientMock.get.mockResolvedValue({ data: { values: [...reportedThread(), answer] } })

    const unanswered = await makeAdapter().getRepliesToReviewComments('100', ['901359884'])
    const discussion = await makeAdapter().getRepliesToReviewComments('100', ['901359884'], true)

    expect(unanswered).toEqual({ replies: [], agentReplyCount: 1 })
    expect(discussion.agentReplyCount).toBe(1)
    expect(discussion.replies.map(r => [r.id, r.parentId, r.author])).toEqual([
      ['901796414', '901359884', 'Fernando'],
      ['901876223', '901796414', 'Dev B'],
      ['901878728', '901876223', 'Dev B'],
      ['901880001', '901876223', 'Agent (prior reply)'],
    ])
  })

  it.each([2, 3, 5])('finds every reply of a human chain %i deep', async depth => {
    clientMock.get.mockResolvedValue({ data: { values: humanChain(depth) } })

    const { replies } = await makeAdapter().getRepliesToReviewComments('100', ['1'])

    expect(idsAndParents(replies)).toEqual(Array.from({ length: depth }, (_, i) => [String(i + 2), String(i + 1)]))
  })

  it('does not depend on the API listing a parent before its child, and returns replies oldest first', async () => {
    const [review, c2, c3, c4] = humanChain(3)
    clientMock.get.mockResolvedValue({ data: { values: [c4, review, c3, c2] } })

    const { replies } = await makeAdapter().getRepliesToReviewComments('100', ['1'])

    expect(idsAndParents(replies)).toEqual([['2', '1'], ['3', '2'], ['4', '3']])
  })

  it('an agent reply in the middle of a human chain answers what came before it', async () => {
    clientMock.get.mockResolvedValue({
      data: { values: [
        comment(1, REVIEW_BODY, '2026-07-01T10:00:00Z', 'Review Bot'),
        comment(2, 'Why?', '2026-07-01T11:00:00Z', 'Dev One', 1),
        comment(3, AGENT_REPLY_BODY, '2026-07-01T12:00:00Z', 'Review Bot', 2),
        comment(4, 'Still unclear', '2026-07-01T13:00:00Z', 'Dev Two', 3),
        comment(5, 'Agreed, unclear', '2026-07-01T14:00:00Z', 'Dev One', 4),
      ] },
    })

    const unanswered = await makeAdapter().getRepliesToReviewComments('100', ['1'])
    const discussion = await makeAdapter().getRepliesToReviewComments('100', ['1'], true)

    expect(unanswered.agentReplyCount).toBe(1)
    expect(idsAndParents(unanswered.replies)).toEqual([['4', '3'], ['5', '4']])
    expect(discussion.replies.map(r => [r.id, r.author])).toEqual([
      ['2', 'Dev One'], ['3', 'Agent (prior reply)'], ['4', 'Dev Two'], ['5', 'Dev One'],
    ])
  })

  it('counts agent replies anywhere in a review thread, never under an unrelated comment', async () => {
    clientMock.get.mockResolvedValue({
      data: { values: [
        comment(1, REVIEW_BODY, '2026-07-01T10:00:00Z', 'Review Bot'),
        comment(2, 'Why?', '2026-07-01T11:00:00Z', 'Dev One', 1),
        comment(3, 'Because of X', '2026-07-01T11:30:00Z', 'Dev Two', 2),
        comment(4, AGENT_REPLY_BODY, '2026-07-01T12:00:00Z', 'Review Bot', 3),
        comment(20, 'Unrelated top-level note', '2026-07-01T12:10:00Z', 'Dev One'),
        comment(21, AGENT_REPLY_BODY, '2026-07-01T12:20:00Z', 'Review Bot', 20),
      ] },
    })

    const { replies, agentReplyCount } = await makeAdapter().getRepliesToReviewComments('100', ['1'])

    expect(agentReplyCount).toBe(1)
    expect(replies).toEqual([])
  })

  it('follows the threads of every review and nothing outside them', async () => {
    clientMock.get.mockResolvedValue({
      data: { values: [
        comment(1, REVIEW_BODY, '2026-07-01T10:00:00Z', 'Review Bot'),
        comment(2, 'old thread q', '2026-07-01T11:00:00Z', 'Dev One', 1),
        comment(3, 'old thread follow-up', '2026-07-01T11:30:00Z', 'Dev Two', 2),
        comment(10, REVIEW_BODY, '2026-07-02T10:00:00Z', 'Review Bot'),
        comment(11, 'new thread q', '2026-07-02T11:00:00Z', 'Dev One', 10),
        comment(12, 'new thread follow-up', '2026-07-02T11:30:00Z', 'Dev Two', 11),
        comment(20, 'Unrelated top-level note', '2026-07-02T12:00:00Z', 'Dev One'),
        comment(21, 'Reply to the unrelated note', '2026-07-02T12:30:00Z', 'Dev Two', 20),
        comment(13, 'late reply in the old thread', '2026-07-02T13:00:00Z', 'Dev One', 3),
      ] },
    })

    const { replies } = await makeAdapter().getRepliesToReviewComments('100', ['1', '10'])

    expect(idsAndParents(replies)).toEqual([['2', '1'], ['3', '2'], ['11', '10'], ['12', '11'], ['13', '3']])
  })

  it('leaves out replies whose parent was deleted (the chain to the review is broken)', async () => {
    clientMock.get.mockResolvedValue({
      data: { values: [
        comment(1, REVIEW_BODY, '2026-07-01T10:00:00Z', 'Review Bot'),
        { ...comment(2, '', '2026-07-01T11:00:00Z', 'Dev One', 1), deleted: true },
        comment(3, 'reply to the deleted comment', '2026-07-01T11:30:00Z', 'Dev Two', 2),
        comment(4, 'and under that', '2026-07-01T11:45:00Z', 'Dev One', 3),
        comment(5, 'direct question', '2026-07-01T12:00:00Z', 'Dev Two', 1),
      ] },
    })

    const { replies } = await makeAdapter().getRepliesToReviewComments('100', ['1'], true)

    expect(idsAndParents(replies)).toEqual([['5', '1']])
  })

  it('survives parent cycles, self-parents and missing parents', async () => {
    clientMock.get.mockResolvedValue({
      data: { values: [
        comment(1, REVIEW_BODY, '2026-07-01T10:00:00Z', 'Review Bot'),
        comment(7, 'cycle a', '2026-07-01T11:00:00Z', 'Dev One', 8),
        comment(8, 'cycle b', '2026-07-01T11:01:00Z', 'Dev One', 7),
        comment(9, 'into the cycle', '2026-07-01T11:02:00Z', 'Dev One', 8),
        comment(10, 'self parent', '2026-07-01T11:03:00Z', 'Dev One', 10),
        comment(11, 'missing parent', '2026-07-01T11:04:00Z', 'Dev One', 999),
        comment(2, 'direct question', '2026-07-01T12:00:00Z', 'Dev Two', 1),
      ] },
    })

    const { replies } = await makeAdapter().getRepliesToReviewComments('100', ['1'])

    expect(idsAndParents(replies)).toEqual([['2', '1']])
  })

  it('one agent reply anywhere marks every older reply answered, since one bundled answer covers all pending', async () => {
    clientMock.get.mockResolvedValue({
      data: { values: [
        comment(1, REVIEW_BODY, '2026-07-01T10:00:00Z', 'Review Bot'),
        comment(2, 'thread X', '2026-07-01T11:00:00Z', 'Dev One', 1),
        comment(3, 'thread X deeper', '2026-07-01T11:30:00Z', 'Dev Two', 2),
        comment(4, 'thread Y', '2026-07-01T11:40:00Z', 'Dev One', 1),
        comment(5, AGENT_REPLY_BODY, '2026-07-01T12:00:00Z', 'Review Bot', 1),
        comment(6, 'thread X after the answer', '2026-07-01T13:00:00Z', 'Dev Two', 3),
      ] },
    })

    const { replies } = await makeAdapter().getRepliesToReviewComments('100', ['1'])

    expect(idsAndParents(replies)).toEqual([['6', '3']])
  })

  it('direct replies and replies to agent replies come back exactly as before', async () => {
    clientMock.get.mockResolvedValue({
      data: { values: [
        comment(1, REVIEW_BODY, '2026-07-01T10:00:00Z', 'Review Bot'),
        richComment(3, 'Why is this HIGH?', '2026-07-01T11:00:00Z', devUser, 1),
        comment(4, AGENT_REPLY_BODY, '2026-07-01T12:00:00Z', 'Review Bot', 1),
        richComment(5, 'One more question', '2026-07-01T13:00:00Z', devUser, 4),
        comment(6, 'Unrelated top-level note', '2026-07-01T13:10:00Z', 'Dev Two'),
        comment(7, 'Direct follow-up', '2026-07-01T14:00:00Z', 'Dev Two', 1),
      ] },
    })

    const unanswered = await makeAdapter().getRepliesToReviewComments('100', ['1'])
    const discussion = await makeAdapter().getRepliesToReviewComments('100', ['1'], true)

    const fernando = { author: 'Fernando', authorId: devUser.uuid }
    expect(unanswered).toEqual({
      replies: [
        { id: '5', parentId: '4', ...fernando, body: 'One more question', createdOn: '2026-07-01T13:00:00Z' },
        { id: '7', parentId: '1', author: 'Dev Two', body: 'Direct follow-up', createdOn: '2026-07-01T14:00:00Z' },
      ],
      agentReplyCount: 1,
    })
    expect(discussion).toEqual({
      replies: [
        { id: '3', parentId: '1', ...fernando, body: 'Why is this HIGH?', createdOn: '2026-07-01T11:00:00Z' },
        { id: '4', parentId: '1', author: 'Agent (prior reply)', body: AGENT_REPLY_BODY, createdOn: '2026-07-01T12:00:00Z' },
        { id: '5', parentId: '4', ...fernando, body: 'One more question', createdOn: '2026-07-01T13:00:00Z' },
        { id: '7', parentId: '1', author: 'Dev Two', body: 'Direct follow-up', createdOn: '2026-07-01T14:00:00Z' },
      ],
      agentReplyCount: 1,
    })
  })
})

describe('getRepliesToReviewComments — a reply to a human is for the agent only when it @-mentions the agent', () => {
  const marks = (replies: { id: string; contextOnly?: true }[]) => replies.map(r => [r.id, r.contextOnly ?? false])
  const nestedUnderDev = (body: string) => [
    richComment(1, REVIEW_BODY, '2026-07-01T10:00:00Z', agentUser),
    richComment(2, 'Why HIGH?', '2026-07-01T11:00:00Z', devUser, 1),
    richComment(3, body, '2026-07-01T12:00:00Z', devB, 2),
  ]

  it('reported thread: only the nested reply that does not mention the bot is context, in both variants', async () => {
    clientMock.get.mockResolvedValue({ data: { values: reportedThread() } })

    const unanswered = await makeAdapter().getRepliesToReviewComments('100', ['901359884'])
    const discussion = await makeAdapter().getRepliesToReviewComments('100', ['901359884'], true)

    const expected = [['901796414', false], ['901876223', true], ['901878728', false]]
    expect(marks(unanswered.replies)).toEqual(expected)
    expect(marks(discussion.replies)).toEqual(expected)
  })

  it.each([
    ['mid-sentence by account id', `does our comments thread make sense @{${AGENT_ID}}?`],
    ['after a mention of a human', `@{${FERNANDO}} agreed, and @{${AGENT_ID}} please confirm`],
    ['by double-braced uuid', '@{{1886cb80-0000-0000-0000-000000000000}} please confirm'],
    ['by plain-text name', 'what do you think @HeyTech?'],
  ])('a nested reply that mentions the bot %s is a question', async (_, body) => {
    clientMock.get.mockResolvedValue({ data: { values: nestedUnderDev(body) } })

    const { replies } = await makeAdapter().getRepliesToReviewComments('100', ['1'])

    expect(marks(replies)).toEqual([['2', false], ['3', false]])
  })

  it.each([
    ['no mention at all', 'I think it is fine'],
    ['a mention of a human only', `@{${FERNANDO}} yes, the attachment tests cover it`],
    ['a code-like token that is not an id', 'see `@{vm.name}` in the template'],
  ])('a nested reply with %s is context', async (_, body) => {
    clientMock.get.mockResolvedValue({ data: { values: nestedUnderDev(body) } })

    const { replies } = await makeAdapter().getRepliesToReviewComments('100', ['1'])

    expect(marks(replies)).toEqual([['2', false], ['3', true]])
  })

  it('a reply to an agent reply needs no mention; one more level down under a human does', async () => {
    clientMock.get.mockResolvedValue({
      data: { values: [
        richComment(1, REVIEW_BODY, '2026-07-01T10:00:00Z', agentUser),
        richComment(2, 'Why HIGH?', '2026-07-01T11:00:00Z', devUser, 1),
        richComment(3, AGENT_REPLY_BODY, '2026-07-01T12:00:00Z', agentUser, 2),
        richComment(4, 'Still unclear', '2026-07-01T13:00:00Z', devB, 3),
        richComment(5, 'Same for me', '2026-07-01T14:00:00Z', devUser, 4),
      ] },
    })

    const { replies, agentReplyCount } = await makeAdapter().getRepliesToReviewComments('100', ['1'])

    expect(agentReplyCount).toBe(1)
    expect(marks(replies)).toEqual([['4', false], ['5', true]])
  })

  it('the directed-reply filter keeps a nested reply that mentions a human first and the bot later', async () => {
    clientMock.get.mockResolvedValue({ data: { values: nestedUnderDev(`@{${FERNANDO}} agreed, and @{${AGENT_ID}} please confirm`) } })
    const adapter = makeAdapter()
    const { replies } = await adapter.getRepliesToReviewComments('100', ['1'])

    const kept = await adapter.filterAddressedToAgent!(replies, new Set())

    expect(kept.map(r => r.id)).toEqual(['2', '3'])
  })

  it('marks never change the agent reply count or what counts as answered', async () => {
    clientMock.get.mockResolvedValue({
      data: { values: [
        richComment(1, REVIEW_BODY, '2026-07-01T10:00:00Z', agentUser),
        richComment(2, 'Why HIGH?', '2026-07-01T11:00:00Z', devUser, 1),
        richComment(3, 'chatter before the answer', '2026-07-01T11:30:00Z', devB, 2),
        richComment(4, AGENT_REPLY_BODY, '2026-07-01T12:00:00Z', agentUser, 1),
        richComment(5, 'chatter after the answer', '2026-07-01T13:00:00Z', devUser, 3),
        richComment(6, `@{${AGENT_ID}} and this one?`, '2026-07-01T14:00:00Z', devB, 3),
      ] },
    })

    const unanswered = await makeAdapter().getRepliesToReviewComments('100', ['1'])
    const discussion = await makeAdapter().getRepliesToReviewComments('100', ['1'], true)

    expect(unanswered.agentReplyCount).toBe(1)
    expect(marks(unanswered.replies)).toEqual([['5', true], ['6', false]])
    expect(discussion.agentReplyCount).toBe(1)
    expect(marks(discussion.replies)).toEqual([['2', false], ['3', true], ['4', false], ['5', true], ['6', false]])
  })

  it('without a derivable agent id-set nothing is marked, with one warning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    clientMock.get.mockResolvedValue({ data: { values: humanChain(3) } })

    const { replies } = await makeAdapter().getRepliesToReviewComments('100', ['1'])

    expect(marks(replies)).toEqual([['2', false], ['3', false], ['4', false]])
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain('Could not derive the agent id-set')
    warn.mockRestore()
  })
})

describe('rate-limit retry wiring', () => {
  it('resends a file lookup that got 429 instead of failing the run', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const limited = Object.assign(new Error('Request failed with status code 429'), { config: { method: 'get', url: '/src/abc/x.md' }, response: { status: 429, headers: { 'retry-after': '0.01' } } })
    clientMock.get.mockRejectedValueOnce(limited).mockResolvedValue({ data: 'content' })

    expect(await makeAdapter().getRepoFileContent('x.md', 'abc')).toBe('content')
    expect(clientMock.get).toHaveBeenCalledTimes(2)
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })
})

describe('redirect follow-up retry', () => {
  it('resends the diff download after a 503 on the redirect target', async () => {
    const axios = (await import('axios')).default as unknown as { get: ReturnType<typeof vi.fn> }
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const down = Object.assign(new Error('Request failed with status code 503'), { config: { method: 'get', url: 'https://cdn.example/diff' }, response: { status: 503, headers: { 'retry-after': '0.01' } } })
    clientMock.get.mockResolvedValue({ status: 302, headers: { location: 'https://cdn.example/diff?sig=secret' } })
    axios.get.mockRejectedValueOnce(down).mockResolvedValue({ status: 200, data: 'diff --git a/x b/x' })

    expect(await makeAdapter().getDiff('1')).toBe('diff --git a/x b/x')
    expect(axios.get).toHaveBeenCalledTimes(2)
    expect(log.mock.calls.flat().join('\n')).not.toContain('secret')
    log.mockRestore()
    warn.mockRestore()
  })
})

describe('target-merge check: PR info and the optional adapter methods', () => {
  const silence = () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    return () => { log.mockRestore(); warn.mockRestore() }
  }

  it('maps destination.commit.hash to targetCommit', async () => {
    const restore = silence()
    clientMock.get.mockResolvedValue({ status: 200, data: {
      id: 7, title: 't', description: '', author: { display_name: 'Dev' },
      source: { branch: { name: 'feature/x' }, commit: { hash: 'aaa111222333' } },
      destination: { branch: { name: 'develop' }, commit: { hash: 'ddd444555666' } },
    } })
    try {
      const info = await makeAdapter().getPullRequestInfo('7')
      expect(info.targetCommit).toBe('ddd444555666')
      expect(info.sourceCommit).toBe('aaa111222333')
    } finally { restore() }
  })

  // Stand-ins for every client the merge check must leave alone, so a call through one of them shows up.
  const isolate = (adapter: BitbucketAdapter) => {
    const others = { client: { get: vi.fn() }, redirectClient: { get: vi.fn() }, optionalClient: { get: vi.fn() }, foundFileClient: { get: vi.fn() } }
    Object.assign(adapter as unknown as Record<string, unknown>, others)
    return Object.values(others).map(c => c.get)
  }

  it('getPrDiffAt fetches /diff/{source}..{target} as text on the merge-check clients and follows the 302 with auth', async () => {
    const axios = (await import('axios')).default as unknown as { get: ReturnType<typeof vi.fn> }
    const restore = silence()
    const location = 'https://api.bitbucket.org/2.0/repositories/ws/repo/diff/aabbcc112233..ddd444555666?topic=true'
    clientMock.get.mockResolvedValue({ status: 302, headers: { location } })
    axios.get.mockResolvedValue({ status: 200, data: 'diff --git a/x b/x\n' })
    const adapter = makeAdapter()
    const untouched = isolate(adapter)
    try {
      expect(await adapter.getPrDiffAt('aabbcc112233', 'ddd444555666')).toBe('diff --git a/x b/x\n')
      expect(clientMock.get).toHaveBeenCalledTimes(1)
      expect(clientMock.get.mock.calls[0][0]).toBe('/repositories/ws/repo/diff/aabbcc112233..ddd444555666')
      expect(clientMock.get.mock.calls[0][1]).toMatchObject({ headers: { Accept: 'text/plain' }, responseType: 'text', maxRedirects: 0 })
      expect(axios.get.mock.calls[0][0]).toBe(location)
      expect(axios.get.mock.calls[0][1]).toMatchObject({ headers: { Accept: 'text/plain', Authorization: expect.stringMatching(/^Basic /) }, responseType: 'text' })
      for (const get of untouched) expect(get).not.toHaveBeenCalled()
    } finally { restore() }
  })

  it('getPrDiffAt follows a redirect to another host without the auth header', async () => {
    const axios = (await import('axios')).default as unknown as { get: ReturnType<typeof vi.fn> }
    const restore = silence()
    clientMock.get.mockResolvedValue({ status: 302, headers: { location: 'https://cdn.example/diff?sig=x' } })
    axios.get.mockResolvedValue({ status: 200, data: 'diff --git a/x b/x\n' })
    try {
      expect(await makeAdapter().getPrDiffAt('aabbcc112233', 'ddd444555666')).toBe('diff --git a/x b/x\n')
      expect(axios.get.mock.calls[0][0]).toBe('https://cdn.example/diff?sig=x')
      expect(axios.get.mock.calls[0][1].headers).toEqual({ Accept: 'text/plain' })
    } finally { restore() }
  })

  it('getCommitParents reads /commit/{sha} on the merge-check client and maps the parent hashes in order', async () => {
    const restore = silence()
    clientMock.get.mockResolvedValue({ status: 200, data: { hash: 'm'.repeat(40), parents: [{ hash: 'p'.repeat(40) }, { hash: 't'.repeat(40) }] } })
    const adapter = makeAdapter()
    const untouched = isolate(adapter)
    try {
      expect(await adapter.getCommitParents('abc123')).toEqual(['p'.repeat(40), 't'.repeat(40)])
      expect(clientMock.get).toHaveBeenCalledWith('/repositories/ws/repo/commit/abc123')
      for (const get of untouched) expect(get).not.toHaveBeenCalled()
    } finally { restore() }
  })

  it('since-found file reads use the bounded client and leave the required one alone', async () => {
    const restore = silence()
    clientMock.get.mockResolvedValue({ status: 200, data: 'content' })
    const adapter = makeAdapter()
    const untouched = isolate(adapter)
    try {
      expect(await adapter.getFileContentOptional('src/a.ts', 'abc123')).toBe('content')
      expect(clientMock.get).toHaveBeenCalledWith('/repositories/ws/repo/src/abc123/src/a.ts', { responseType: 'text' })
      for (const get of untouched) expect(get).not.toHaveBeenCalled()
    } finally { restore() }
  })

  const prefix = 'abcdef012345'
  const head = 'f'.repeat(40)

  it('is an ancestor when the merge base is the prefixed commit, on the merge-check client', async () => {
    const restore = silence()
    clientMock.get.mockResolvedValue({ status: 200, data: { hash: prefix + '6'.repeat(28) } })
    const adapter = makeAdapter()
    const untouched = isolate(adapter)
    try {
      expect(await adapter.ancestorCommit(prefix, head)).toBe(prefix + '6'.repeat(28))
      expect(clientMock.get).toHaveBeenCalledWith(`/repositories/ws/repo/merge-base/${prefix}..${head}`)
      for (const get of untouched) expect(get).not.toHaveBeenCalled()
    } finally { restore() }
  })

  it('is not one when the merge base is another commit or the commit is unknown, and other errors throw', async () => {
    const restore = silence()
    const axios = (await import('axios')).default as unknown as { isAxiosError: ReturnType<typeof vi.fn> }
    try {
      clientMock.get.mockResolvedValue({ status: 200, data: { hash: '1'.repeat(40) } })
      expect(await makeAdapter().ancestorCommit(prefix, head)).toBeNull()
      clientMock.get.mockResolvedValue({ status: 200, data: {} })
      expect(await makeAdapter().ancestorCommit(prefix, head)).toBeNull()
      axios.isAxiosError.mockImplementation((e: { response?: unknown }) => !!e?.response)
      clientMock.get.mockRejectedValue(Object.assign(new Error('nope'), { response: { status: 404 } }))
      expect(await makeAdapter().ancestorCommit(prefix, head)).toBeNull()
      clientMock.get.mockRejectedValue(new Error('boom'))
      await expect(makeAdapter().ancestorCommit(prefix, head)).rejects.toThrow('boom')
    } finally { axios.isAxiosError.mockImplementation(() => false); restore() }
  })
})

describe('instructions lookup under rate limits (real adapter, fake timers)', () => {
  const httpErr = (status: number, url: string, headers: Record<string, string> = {}) =>
    Object.assign(new Error(`Request failed with status code ${status}`), { config: { method: 'get', url }, response: { status, headers } })
  let warnLines: string[]
  let logLines: string[]
  let restore: () => void
  let axiosMock: { isAxiosError: ReturnType<typeof vi.fn> }

  beforeEach(async () => {
    vi.useFakeTimers()
    warnLines = []
    logLines = []
    const log = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logLines.push(a.map(String).join(' ')) })
    const warn = vi.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => { warnLines.push(a.map(String).join(' ')) })
    restore = () => { log.mockRestore(); warn.mockRestore() }
    axiosMock = (await import('axios')).default as unknown as { isAxiosError: ReturnType<typeof vi.fn> }
    axiosMock.isAxiosError.mockImplementation((e: { response?: { status?: number } }) => e?.response?.status === 404)
  })

  afterEach(() => {
    vi.useRealTimers()
    axiosMock.isAxiosError.mockImplementation(() => false)
    clientMock.get.mockReset()
    restore()
  })

  const sleeps = () => warnLines.map(l => l.match(/retry \d\/\d in (\d+)s$/)?.[1]).filter((s): s is string => !!s).map(Number)
  const settle = async <T>(p: Promise<T>): Promise<{ v?: T; e?: unknown }> => {
    const out = p.then(v => ({ v }), (e: unknown) => ({ e }))
    await vi.runAllTimersAsync()
    return out
  }

  it('once the probe budget is spent, a found-file fetch still retries, and a second found fetch shares the 35 s', async () => {
    const waitAll = { 'retry-after': '30' }
    clientMock.get
      .mockRejectedValueOnce(httpErr(429, '/p1', waitAll)).mockRejectedValueOnce(httpErr(429, '/p1', waitAll))
      .mockRejectedValueOnce(httpErr(429, '/p2', waitAll))
      .mockRejectedValueOnce(httpErr(429, '/f1')).mockRejectedValueOnce(httpErr(429, '/f1')).mockResolvedValueOnce({ status: 200, data: 'content' })
      .mockRejectedValue(httpErr(429, '/f2'))
    const adapter = makeAdapter()

    expect((await settle(adapter.getRepoFileContent('p1.md', 'abc'))).e).toBeDefined()
    expect((await settle(adapter.getRepoFileContent('p2.md', 'abc'))).e).toBeDefined()
    expect(await settle(adapter.getRepoFileContent('f1.md', 'abc', { found: true }))).toEqual({ v: 'content' })
    expect((await settle(adapter.getRepoFileContent('f2.md', 'abc', { found: true }))).e).toBeDefined()

    expect(sleeps()).toEqual([30, 3, 8, 3, 8])
    expect(clientMock.get).toHaveBeenCalledTimes(9)
    expect(warnLines.filter(l => l.includes('retry budget'))).toEqual([
      '  [bitbucket] retry budget (30s) spent - failing without further retries',
      '  [bitbucket] retry budget (35s) spent - failing without further retries',
    ])
  })

  it('lookupRetry false: 3 s then 24 s on the 30 s budget, and { found: true } spends that same budget', async () => {
    clientMock.get
      .mockRejectedValueOnce(httpErr(429, '/p1')).mockRejectedValueOnce(httpErr(429, '/p1')).mockResolvedValueOnce({ status: 200, data: 'link' })
      .mockRejectedValueOnce(httpErr(429, '/f1')).mockResolvedValueOnce({ status: 200, data: 'content' })
      .mockRejectedValue(httpErr(429, '/f2'))
    const adapter = new BitbucketAdapter('https://api.bitbucket.org/2.0', 'ws', 'bot@co.com', 'token', false)
    adapter.setRepoSlug('repo')

    expect(await settle(adapter.getRepoFileContent('p1.md', 'abc'))).toEqual({ v: 'link' })
    expect(await settle(adapter.getRepoFileContent('f1.md', 'abc', { found: true }))).toEqual({ v: 'content' })
    expect((await settle(adapter.getRepoFileContent('f2.md', 'abc', { found: true }))).e).toBeDefined()

    expect(sleeps()).toEqual([3, 24, 3])
    expect(clientMock.get).toHaveBeenCalledTimes(6)
    expect(warnLines.filter(l => l.includes('retry budget'))).toEqual(['  [bitbucket] retry budget (30s) spent - failing without further retries'])
  })

  const PR: PRInfo = { id: '1', title: 't', description: '', author: 'dev', sourceBranch: 'feature/x', targetBranch: 'develop', sourceCommit: 'abc123def456' }
  const ROLE = '## ROLE\nShared reviewer.'
  const MISS = [429, 404]
  const sourceProbes = (last: (number | string)[]) => ({
    'abc123def456/.agent-review-instructions.md': [...MISS],
    'abc123def456/docs/.agent-review-instructions.md': [...MISS],
    'abc123def456/app/.agent-review-instructions.md': [...MISS],
    'abc123def456/app/docs/.agent-review-instructions.md': last,
  })
  const script = (plan: Record<string, (number | string)[]>) => clientMock.get.mockImplementation(async (url: string) => {
    const next = plan[url.replace('/repositories/ws/repo/src/', '')]?.shift() ?? 404
    if (typeof next === 'number') throw httpErr(next, url)
    return { status: 200, data: next }
  })
  const lookup = () => settle(loadPrompt(makeAdapter(), PR, undefined, [{ path: 'app/src/Main.groovy', status: 'modified' }]))

  it.each([
    ['four probes, the last holding the symlink', {
      ...sourceProbes([429, '../../.github/prompts/review.prompt.md']),
      'abc123def456/.github/prompts/review.prompt.md': [429, 429, ROLE],
    }, [3, 3, 3, 3, 3, 8]],
    ['five probes, the symlink at the target branch root', {
      ...sourceProbes([...MISS]),
      'develop/.agent-review-instructions.md': [429, './.github/prompts/review.prompt.md'],
      'develop/.github/prompts/review.prompt.md': [429, 429, ROLE],
    }, [3, 3, 3, 3, 3, 3, 8]],
  ])('PR 9104 replay, %s: every probe 429 then answered, the found file 429, 429, 200 → the repo prompt loads', async (_name, plan, waits) => {
    script(plan as Record<string, (number | string)[]>)

    const { v } = await lookup()

    expect(v!.source).toBe('repo')
    expect(v!.content).toContain('Shared reviewer.')
    expect('lookupFailed' in v!).toBe(false)
    expect(sleeps()).toEqual(waits)
  })

  it('PR 9104 replay, the found file still 429 after 3 s, 8 s and 24 s → lookupFailed and the default prompt, with the log line', async () => {
    script({
      ...sourceProbes([429, '../../.github/prompts/review.prompt.md']),
      'abc123def456/.github/prompts/review.prompt.md': [429, 429, 429, 429],
    })

    const { v } = await lookup()

    expect(v).toMatchObject({ source: 'default', lookupFailed: true })
    expect(sleeps()).toEqual([3, 3, 3, 3, 3, 8, 24])
    expect(logLines).toContain('Could not check for .agent-review-instructions.md (lookup failed) — using default prompt')
  })

  it('ENABLE_INSTRUCTIONS_LOOKUP_RETRY=false, PR 9104 replay: 3/24/96 s on one 30 s budget shared with the found file → the lookup fails, reported as not found', async () => {
    script({
      ...sourceProbes([429, '../../.github/prompts/review.prompt.md']),
      'abc123def456/.github/prompts/review.prompt.md': [429, 429, ROLE],
    })
    config.review.instructionsLookupRetry = false
    try {
      const adapter = new BitbucketAdapter('https://api.bitbucket.org/2.0', 'ws', 'bot@co.com', 'token', false)
      adapter.setRepoSlug('repo')
      const internals = adapter as unknown as Record<string, unknown>
      expect(internals.foundFileClient).toBe(internals.optionalClient)

      const { v } = await settle(loadPrompt(adapter, PR, undefined, [{ path: 'app/src/Main.groovy', status: 'modified' }]))

      expect(Object.keys(v!)).toEqual(['content', 'source'])
      expect(v!.source).toBe('default')
      expect(sleeps()).toEqual([3, 3, 3, 3, 3])
      expect(warnLines.filter(l => /retry \d\/\d in/.test(l)).every(l => l.endsWith('/3 in 3s'))).toBe(true)
      expect(warnLines.filter(l => l.includes('retry budget'))).toEqual(['  [bitbucket] retry budget (30s) spent - failing without further retries'])
      expect(warnLines).toContain('Warning: lookup of .agent-review-instructions.md failed (Request failed with status code 429; GET /repositories/ws/repo/src/abc123def456/.github/prompts/review.prompt.md) - continuing without repo instructions')
      expect(logLines).toContain('No .agent-review-instructions.md found in source or target branch — using default prompt')
      expect(logLines.some(l => l.startsWith('Could not check'))).toBe(false)
      expect(clientMock.get.mock.calls.filter(([url]) => String(url).endsWith('/.github/prompts/review.prompt.md'))).toHaveLength(2)
      expect(clientMock.get).toHaveBeenCalledTimes(10)
    } finally { config.review.instructionsLookupRetry = true }
  })
})

describe('target-merge check retry budget (real adapter, fake timers)', () => {
  const httpErr = (status: number, url: string, after?: string) =>
    Object.assign(new Error(`Request failed with status code ${status}`), { config: { method: 'get', url }, response: { status, headers: after ? { 'retry-after': after } : {} } })
  let warnLines: string[]
  let restore: () => void

  beforeEach(() => {
    vi.useFakeTimers()
    clientMock.get.mockReset()
    warnLines = []
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const warn = vi.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => { warnLines.push(a.map(String).join(' ')) })
    restore = () => { log.mockRestore(); warn.mockRestore() }
  })

  afterEach(() => {
    vi.useRealTimers()
    clientMock.get.mockReset()
    restore()
  })

  const sleeps = () => warnLines.map(l => l.match(/retry \d\/\d in (\d+)s$/)?.[1]).filter((s): s is string => !!s).map(Number)
  const settle = async <T>(p: Promise<T>): Promise<{ v?: T; e?: unknown }> => {
    const out = p.then(v => ({ v }), (e: unknown) => ({ e }))
    await vi.runAllTimersAsync()
    return out
  }
  // Per URL fragment: a number fails with that status, [status, retryAfter] adds the header, anything else is the response body; the last entry repeats.
  const script = (plan: Record<string, unknown[]>) => clientMock.get.mockImplementation(async (url: string) => {
    const queue = plan[Object.keys(plan).find(k => url.includes(k)) ?? ''] ?? [404]
    const next = queue.length > 1 ? queue.shift() : queue[0]
    if (typeof next === 'number') throw httpErr(next, url)
    if (Array.isArray(next)) throw httpErr(next[0] as number, url, next[1] as string)
    return { status: 200, data: next }
  })
  const REVIEWS = { values: [comment(1, REVIEW_BODY, '2026-07-01T10:00:00Z')] }

  it.each([
    ['getPrDiffAt, repeated 500s', '/diff/', 500, (a: BitbucketAdapter) => a.getPrDiffAt('aabbcc112233', 'ddd444555666')],
    ['getCommitParents, repeated 429s', '/commit/', 429, (a: BitbucketAdapter) => a.getCommitParents('abc123')],
  ])('%s → gives up on its own 30 s budget, and a later required call still gets the full 3/24/96 s schedule', async (_name, path, status, call) => {
    script({ [path]: [status], '/comments': [500, 500, 500, REVIEWS] })
    const adapter = makeAdapter()

    expect((await settle<unknown>(call(adapter))).e).toBeDefined()
    const { v } = await settle(adapter.getPreviousReviewComments('100'))

    expect(v!.map(r => r.id)).toEqual(['1'])
    expect(sleeps()).toEqual([3, 8, 3, 24, 96])
    expect(warnLines.filter(l => l.includes('retry budget'))).toEqual(['  [bitbucket] retry budget (30s) spent - failing without further retries'])
  })

  it('a failing redirect hop of getPrDiffAt gives up on its own 30 s budget, and a later getDiff redirect still gets the full 3/24/96 s schedule', async () => {
    const axios = (await import('axios')).default as unknown as { get: ReturnType<typeof vi.fn> }
    const hop = 'https://api.bitbucket.org/2.0/hop/'
    clientMock.get.mockImplementation(async (url: string) => ({ status: 302, headers: { location: hop + (url.includes('/diff/') ? 'merge' : 'pr') } }))
    let prFailures = 3
    axios.get.mockImplementation(async (url: string) => {
      if (url.endsWith('/merge') || prFailures-- > 0) throw httpErr(500, url)
      return { status: 200, data: 'diff --git a/x b/x\n' }
    })
    try {
      const adapter = makeAdapter()
      expect((await settle(adapter.getPrDiffAt('aabbcc112233', 'ddd444555666'))).e).toBeDefined()
      expect(await settle(adapter.getDiff('1'))).toEqual({ v: 'diff --git a/x b/x\n' })
      expect(sleeps()).toEqual([3, 8, 3, 24, 96])
    } finally { axios.get.mockReset() }
  })

  it('the merge check and the instructions lookup never spend each other\'s budget', async () => {
    script({ '/diff/': [[429, '30'], [429, '20']], '/src/': [[429, '30'], 'content'] })
    const adapter = makeAdapter()

    expect((await settle(adapter.getPrDiffAt('aabbcc112233', 'ddd444555666'))).e).toBeDefined()
    expect(await settle(adapter.getRepoFileContent('x.md', 'abc'))).toEqual({ v: 'content' })
    expect(sleeps()).toEqual([30, 30])

    warnLines = []
    const fresh = makeAdapter()
    script({ '/src/': [[429, '30'], [429, '20']], '/diff/': [[429, '20'], 'diff --git a/x b/x\n'] })
    expect((await settle(fresh.getRepoFileContent('x.md', 'abc'))).e).toBeDefined()
    expect(await settle(fresh.getPrDiffAt('aabbcc112233', 'ddd444555666'))).toEqual({ v: 'diff --git a/x b/x\n' })
    expect(sleeps()).toEqual([30, 20])
  })
})

describe('replyAgentIdentity', () => {
  it('is null before any replies were read, then the ids and names of the footer authors', async () => {
    clientMock.get.mockResolvedValue({ data: { values: reportedThread() } })
    const adapter = makeAdapter()
    expect(adapter.replyAgentIdentity()).toBeNull()

    await adapter.getRepliesToReviewComments('100', ['901359884'])

    const who = adapter.replyAgentIdentity()!
    expect(who.ids).toContain(AGENT_ID)
    expect(who.names).toEqual(expect.arrayContaining(['heytech']))
  })

  it('stays null when no comment carries the agent footer', async () => {
    clientMock.get.mockResolvedValue({ data: { values: [richComment(5, 'hello', '2026-07-01T10:00:00Z', devUser)] } })
    const adapter = makeAdapter()
    await adapter.getRepliesToReviewComments('100', [])
    expect(adapter.replyAgentIdentity()).toBeNull()
  })
})
