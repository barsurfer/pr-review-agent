import { describe, it, expect, vi, beforeEach } from 'vitest'
import { AzureDevOpsAdapter } from '../azure.js'
import { FakeAzure, sha, httpError, BOT_ID, HUMAN_ID } from './azure-fake.js'
import { buildReplyFooter, buildReviewFooter } from '../../review/formatter.js'

const { clientMock } = vi.hoisted(() => {
  process.env.ANTHROPIC_API_KEY ??= 'test-key'
  return { clientMock: { get: vi.fn(), post: vi.fn(), patch: vi.fn() } }
})

vi.mock('axios', () => ({ default: { create: vi.fn(() => clientMock), isAxiosError: (e: any) => Boolean(e && e.isAxiosError) } }))

const BOT = { id: BOT_ID.toUpperCase(), displayName: 'Review Bot' }
const HUMAN = { id: HUMAN_ID, displayName: 'Jane Doe' }
const OTHER = '55555555-5555-4555-8555-555555555555'
const any = (): boolean => true

let fake: FakeAzure
let adapter: AzureDevOpsAdapter

function setup(agentAccountId = ''): void {
  fake = new FakeAzure({ lastMergeSourceCommit: sha(1), lastMergeTargetCommit: sha(2) })
  clientMock.get.mockImplementation(fake.get)
  clientMock.post.mockImplementation(fake.post)
  clientMock.patch.mockImplementation(fake.patch)
  adapter = new AzureDevOpsAdapter('https://dev.azure.com', 'my org', 'proj', 'pat', '', false, undefined, agentAccountId)
  adapter.setRepoSlug('repo')
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
  setup()
})

describe('listMarkedThreads mapping', () => {
  it('gives the root a composite id and the thread id as seq, and children thread-local ids parented on the root', async () => {
    fake.addThread('seed')
    const t = fake.addThread('root body', { author: BOT })
    fake.addComment(t.id, 'first reply', { author: HUMAN })
    fake.addComment(t.id, 'second reply', { author: HUMAN })
    const [, thread] = await adapter.listMarkedThreads('7', any)
    expect(thread.root).toMatchObject({ id: `${t.id}:1`, seq: t.id, body: 'root body', url: `https://dev.azure.com/my%20org/proj/_git/repo/pullrequest/7?discussionId=${t.id}` })
    expect(thread.comments.map(c => [c.id, c.seq, c.parentId])).toEqual([['2', 2, `${t.id}:1`], ['3', 3, `${t.id}:1`]])
    expect(thread.resolved).toBe(false)
  })

  it('keeps a numeric parent for a reply to a live reply, and falls back to the root for a missing or deleted parent', async () => {
    const t = fake.addThread('root')
    fake.addComment(t.id, 'a')
    fake.addComment(t.id, 'reply to a', { parent: 2 })
    fake.addComment(t.id, 'gone', { deleted: true })
    fake.addComment(t.id, 'reply to gone', { parent: 4 })
    fake.addComment(t.id, 'reply to nothing', { parent: 99 })
    const [thread] = await adapter.listMarkedThreads('7', any)
    expect(thread.comments.map(c => [c.id, c.parentId])).toEqual([['2', '1:1'], ['3', '2'], ['5', '1:1'], ['6', '1:1']])
  })

  it('omits deleted comments and system comments', async () => {
    const t = fake.addThread('root')
    fake.addComment(t.id, 'removed', { deleted: true })
    fake.addComment(t.id, 'Jane voted', { type: 'system' })
    fake.addComment(t.id, 'kept')
    const [thread] = await adapter.listMarkedThreads('7', any)
    expect(thread.comments.map(c => c.body)).toEqual(['kept'])
  })

  it('drops a thread whose root comment is deleted and a deleted thread', async () => {
    const a = fake.addThread('root')
    a.comments[0].isDeleted = true
    fake.addComment(a.id, 'orphan')
    fake.addThread('deleted thread', { deleted: true })
    expect(await adapter.listMarkedThreads('7', any)).toEqual([])
  })

  it('lists only threads whose root satisfies the marker test', async () => {
    fake.addThread('plain')
    fake.addThread('MARK this')
    const marked = await adapter.listMarkedThreads('7', b => b.startsWith('MARK'))
    expect(marked.map(t => t.root.body)).toEqual(['MARK this'])
  })

  it('maps a file thread context to inline and never reports a resolved thread', async () => {
    const t = fake.addThread('root', { context: { filePath: '/src/a.ts', rightFileStart: { line: 12, offset: 1 } } })
    t.status = 'closed'
    const [thread] = await adapter.listMarkedThreads('7', any)
    expect(thread.root.inline).toEqual({ path: 'src/a.ts', line: 12 })
    expect(thread.resolved).toBe(false)
  })

  it('lowercases author ids and falls back to Unknown for a missing name', async () => {
    const t = fake.addThread('root', { author: BOT })
    fake.addComment(t.id, 'x', { author: { id: HUMAN_ID.toUpperCase() } as never })
    const [thread] = await adapter.listMarkedThreads('7', any)
    expect(thread.root.authorIds).toEqual([BOT_ID])
    expect(thread.comments[0]).toMatchObject({ authorIds: [HUMAN_ID], author: 'Unknown' })
  })

  describe('full', () => {
    const grow = (id: number, to: number): void => { for (let i = fake.threads[0].comments.length + 1; i <= to; i++) fake.addComment(id, `c${i}`) }

    it('is set at 500 live comments', async () => {
      const t = fake.addThread('root')
      grow(t.id, 500)
      expect((await adapter.listMarkedThreads('7', any))[0].full).toBe(true)
    })

    it('is not set at 499', async () => {
      const t = fake.addThread('root')
      grow(t.id, 499)
      expect((await adapter.listMarkedThreads('7', any))[0].full).toBeUndefined()
    })

    it('counts a deleted comment 500 even though it is filtered from the list', async () => {
      const t = fake.addThread('root')
      grow(t.id, 499)
      fake.addComment(t.id, 'gone', { deleted: true })
      const [thread] = await adapter.listMarkedThreads('7', any)
      expect(thread.comments).toHaveLength(498)
      expect(thread.full).toBe(true)
    })

    it('counts system comments', async () => {
      const t = fake.addThread('root')
      for (let i = 0; i < 499; i++) fake.addComment(t.id, 'vote', { type: 'system' })
      expect((await adapter.listMarkedThreads('7', any))[0].full).toBe(true)
    })
  })
})

describe('writes', () => {
  it('postTopLevelComment posts a text thread with no status and returns the composite id with a lowercased author', async () => {
    fake.bot = BOT
    const posted = await adapter.postTopLevelComment('7', 'hello')
    expect(fake.writes[0]).toMatchObject({ method: 'POST', url: '/repositories/repo/pullRequests/7/threads', data: { comments: [{ parentCommentId: 0, content: 'hello', commentType: 1 }] } })
    expect(fake.writes[0].data).not.toHaveProperty('status')
    expect(posted).toMatchObject({ id: '1:1', authorIds: [BOT_ID] })
  })

  it('postThreadComment replies under the root comment and returns a thread-local id', async () => {
    const t = fake.addThread('root')
    fake.addComment(t.id, 'q')
    fake.bot = BOT
    const posted = await adapter.postThreadComment('7', `${t.id}:1`, 'answer')
    expect(fake.writes[0]).toMatchObject({ url: `/repositories/repo/pullRequests/7/threads/${t.id}/comments`, data: { content: 'answer', parentCommentId: 1, commentType: 1 } })
    expect(posted).toMatchObject({ id: '3', editId: `${t.id}:3`, authorIds: [BOT_ID] })
  })

  it('editComment patches the content of the split composite id', async () => {
    const t = fake.addThread('root')
    await adapter.editComment('7', `${t.id}:1`, 'new body')
    expect(fake.writes[0]).toMatchObject({ method: 'PATCH', url: `/repositories/repo/pullRequests/7/threads/${t.id}/comments/1`, data: { content: 'new body' } })
    expect(t.comments[0].content).toBe('new body')
  })

  it('editComment rejects an id without a thread', async () => {
    await expect(adapter.editComment('7', '2', 'x')).rejects.toThrow(/thread:comment/)
    expect(fake.writes).toHaveLength(0)
  })

  it('surfaces a 404 on edit and a refused post', async () => {
    await expect(adapter.editComment('7', '9:1', 'x')).rejects.toMatchObject({ response: { status: 404 } })
    fake.failWrite = () => httpError(403)
    await expect(adapter.postTopLevelComment('7', 'x')).rejects.toMatchObject({ response: { status: 403 } })
  })
})

describe('unblockSummary', () => {
  const patches = (): string[] => fake.writes.filter(w => w.method === 'PATCH').map(w => w.url.replace(/^.*pullRequests\/7/, ''))
  const listed = async (status?: string): Promise<{ t: ReturnType<FakeAzure['addThread']>; id: string }> => {
    const t = fake.addThread('MARK summary', { author: BOT })
    if (status === undefined) delete t.status
    else t.status = status
    await adapter.listMarkedThreads('7', any)
    return { t, id: `${t.id}:1` }
  }

  it('patches an Active summary to no status once, with no content edit', async () => {
    const { t, id } = await listed('active')
    await adapter.unblockSummary('7', id)
    await adapter.unblockSummary('7', id)
    expect(patches()).toEqual([`/threads/${t.id}`])
    expect(fake.writes[0].data).toEqual({ status: 0 })
    expect(t.status).toBeUndefined()
  })

  it('patches a pending summary too', async () => {
    const { id } = await listed('pending')
    await adapter.unblockSummary('7', id)
    expect(patches()).toHaveLength(1)
  })

  it.each(['closed', 'byDesign', 'fixed', 'wontFix', undefined])('leaves a %s summary alone', async status => {
    const { t, id } = await listed(status)
    await adapter.unblockSummary('7', id)
    expect(patches()).toEqual([])
    expect(t.status).toBe(status)
  })

  it.each([1, 6])('treats the numeric status %i as blocking', async n => {
    const { t, id } = await listed()
    ;(t as any).status = n
    await adapter.listMarkedThreads('7', any)
    await adapter.unblockSummary('7', id)
    expect(patches()).toEqual([`/threads/${t.id}`])
  })

  it('never patches a file-anchored root', async () => {
    const t = fake.addThread('MARK finding', { author: BOT, context: { filePath: '/src/a.ts', rightFileStart: { line: 1, offset: 1 } } })
    await adapter.listMarkedThreads('7', any)
    await adapter.unblockSummary('7', `${t.id}:1`)
    expect(patches()).toEqual([])
  })

  it('does not patch a root that was never listed as marked', async () => {
    const t = fake.addThread('plain', { author: BOT })
    await adapter.unblockSummary('7', `${t.id}:1`)
    expect(patches()).toEqual([])
  })

  it('a dry run logs and does not patch', async () => {
    const { t, id } = await listed('active')
    await adapter.unblockSummary('7', id, true)
    expect(patches()).toEqual([])
    expect(t.status).toBe('active')
  })

  it('warns and resolves when the status patch fails, and does not retry in the run', async () => {
    const { t, id } = await listed('active')
    fake.failWrite = () => httpError(403)
    await expect(adapter.unblockSummary('7', id)).resolves.toBeUndefined()
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('could not be made non-blocking'))
    await adapter.unblockSummary('7', id)
    expect(patches()).toHaveLength(1)
    expect(t.status).toBe('active')
  })
})

describe('getAgentIdentity', () => {
  it('asks connectionData on the organisation with the preview version and lowercases id and name', async () => {
    fake.bot = BOT
    const who = await adapter.getAgentIdentity()
    expect(clientMock.get).toHaveBeenCalledWith('https://dev.azure.com/my%20org/_apis/connectionData', { params: { 'api-version': '7.1-preview' } })
    expect(who).toEqual({ ids: [BOT_ID], names: ['review bot'] })
  })

  it('returns an empty identity when the call fails', async () => {
    fake.connectionStatus = 401
    expect(await adapter.getAgentIdentity()).toEqual({ ids: [], names: [] })
  })
})

describe('created thread response', () => {
  it('without a comment is an error the writer treats as an uncertain create', async () => {
    clientMock.post.mockResolvedValueOnce({ data: { id: 5 } })
    await expect(adapter.postTopLevelComment('7', 'x')).rejects.toThrow(/had no comment/)
    clientMock.post.mockResolvedValueOnce({ data: { id: 5, comments: [{}] } })
    await expect(adapter.postTopLevelComment('7', 'x')).rejects.toThrow(/had no comment/)
  })
})

describe('mentionedIds', () => {
  const GUID = '9F2C41D0-0000-4000-8000-00000000ABCD'

  it('reads @<GUID> in any case and lowercases it', () => {
    expect(adapter.mentionedIds(`@<${GUID}> hi, and @<${GUID.toLowerCase()}> again`)).toEqual([GUID.toLowerCase()])
  })

  it('reads the older HTML form', () => {
    expect(adapter.mentionedIds(`<a href="#" data-vss-mention="version:2.0,${GUID}">@Bot</a> hi`)).toEqual([GUID.toLowerCase()])
    expect(adapter.mentionedIds(`<a data-vss-mention="version:2,${GUID}">@Bot</a>`)).toEqual([GUID.toLowerCase()])
  })

  it('returns every distinct id of several mentions', () => {
    const other = '11111111-1111-4111-8111-111111111111'
    expect(adapter.mentionedIds(`@<${GUID}> @<${other}>`)).toEqual([GUID.toLowerCase(), other])
  })

  it('ignores code spans and fences, plain names and non-GUID tokens', () => {
    expect(adapter.mentionedIds('`@<' + GUID + '>` and ```\n@<' + GUID + '>\n``` and @Review Bot and @<not-a-guid> and @{' + GUID + '}')).toEqual([])
  })
})

describe('replyAgentIdentity', () => {
  const review = (): void => {
    fake.addThread(`review\n\n${buildReviewFooter('review-bot', 'claude-sonnet-5-5', 'default', 1, 'abc123456789', 'build1')}`, { author: BOT })
  }

  it('is null before anything is known', () => {
    expect(adapter.replyAgentIdentity()).toBeNull()
  })

  it('takes the review footer author only; a person quoting a reply footer adds nothing', async () => {
    review()
    fake.addComment(1, `answer\n\n${buildReplyFooter('review-bot', 'claude-sonnet-5-5')}`, { author: { id: OTHER, displayName: 'Other Bot' } })
    fake.addComment(1, 'human', { author: HUMAN })
    await adapter.getRepliesToReviewComments('7', ['1:1'], true)
    const who = adapter.replyAgentIdentity()!
    expect(who).toEqual({ ids: [BOT_ID], names: ['review bot'] })
  })

  it('falls back to the configured AGENT_ACCOUNT_ID, lowercased, when no footer author is seen', () => {
    setup('9F2C41D0-0000-4000-8000-0000000000AA')
    expect(adapter.replyAgentIdentity()).toEqual({ ids: ['9f2c41d0-0000-4000-8000-0000000000aa'], names: [] })
  })

  it('uses the configured id alone when one is set', async () => {
    setup(OTHER.toUpperCase())
    review()
    await adapter.getRepliesToReviewComments('7', ['1:1'])
    expect(adapter.replyAgentIdentity()).toEqual({ ids: [OTHER], names: [] })
  })
})
