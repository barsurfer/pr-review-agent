import { describe, it, expect, vi, beforeEach } from 'vitest'
import axios from 'axios'
import { AzureDevOpsAdapter } from '../azure.js'
import { config, validateAzureConfig } from '../../config.js'
import { buildReviewFooter, buildReplyFooter } from '../../review/formatter.js'
import { filterDiff, countChangedLines, scanTodos } from '../../review/parsers.js'

// ---------------------------------------------------------------------------
// Azure DevOps adapter (WIP). The risk lives in diff reconstruction: Azure has
// no native unified diff, so getDiff rebuilds one from the change list + blob
// content. These tests pin that the reconstructed diff is byte-compatible with
// the existing parsers (filterDiff / countChangedLines / scanTodos) and that
// thread ⇄ composite-id comment handling never loops on the agent's own replies.
// ---------------------------------------------------------------------------

const { clientMock } = vi.hoisted(() => {
  // config.ts (imported, not mocked here) requires ANTHROPIC_API_KEY at load.
  process.env.ANTHROPIC_API_KEY ??= 'test-key'
  return { clientMock: { get: vi.fn(), post: vi.fn() } }
})

vi.mock('axios', () => ({
  default: {
    create: vi.fn(() => clientMock),
    isAxiosError: (e: any) => Boolean(e && e.isAxiosError),
  },
}))

// --- Fixtures --------------------------------------------------------------

const PR = {
  pullRequestId: 42,
  title: 'Add feature',
  description: 'Does things',
  createdBy: { displayName: 'Dev One' },
  sourceRefName: 'refs/heads/feature/x',
  targetRefName: 'refs/heads/main',
  lastMergeSourceCommit: { commitId: 'HEAD' },
  lastMergeTargetCommit: { commitId: 'BASE' },
}

const COMMIT_DIFF = {
  baseCommit: 'BASE',
  targetCommit: 'HEAD',
  allChangesIncluded: true,
  changes: [
    { item: { path: '/src/app.ts', gitObjectType: 'blob' }, changeType: 'edit' },
    { item: { path: '/src/new.ts', gitObjectType: 'blob' }, changeType: 'add' },
    { item: { path: '/src/old.ts', gitObjectType: 'blob' }, changeType: 'delete' },
    { item: { path: '/src/b.ts', gitObjectType: 'blob', originalPath: '/src/a.ts' }, changeType: 'rename' },
    { item: { path: '/src', gitObjectType: 'tree', isFolder: true }, changeType: 'edit' },   // folder — must be skipped
    { item: { path: '/package-lock.json', gitObjectType: 'blob' }, changeType: 'add' },
  ],
}

// keyed by "path@version"
const FILES: Record<string, string> = {
  '/src/app.ts@BASE': 'const a = 1\nconst b = 2\nconst c = 3\n',
  '/src/app.ts@HEAD': 'const a = 1\nconst b = 20\nconst c = 3\n',
  '/src/new.ts@HEAD': 'export const x = 1\n// TODO: wire this up\n',
  '/src/old.ts@BASE': 'export const gone = true\n',
  '/src/a.ts@BASE': "export const name = 'a'\n",
  '/src/b.ts@HEAD': "export const name = 'b'\n",
  '/package-lock.json@HEAD': '{"lockfileVersion":3}\n',
}

function routeGet(url: string, config: any = {}): Promise<any> {
  if (url.includes('/threads')) return Promise.resolve({ data: { value: [] } })
  if (url.includes('/items')) {
    const key = `${config.params.path}@${config.params['versionDescriptor.version'] ?? 'DEFAULT'}`
    if (key in FILES) return Promise.resolve({ data: FILES[key] })
    return Promise.reject({ isAxiosError: true, response: { status: 404 } })
  }
  if (url.includes('/diffs/commits')) return Promise.resolve({ data: COMMIT_DIFF })
  if (url.includes('/commits')) return Promise.resolve({ data: { value: [{ commitId: 'BASE' }] } })
  if (url.includes('/pullRequests/')) return Promise.resolve({ data: PR })
  return Promise.reject(new Error('unexpected url ' + url))
}

const REVIEW_BODY = '### Summary\nAll good.' + buildReviewFooter('bot@co.com', 'claude-haiku-4-5-20251001', 'repo', 1, 'aabbcc112233', '919a10b')
const AGENT_REPLY_BODY = 'Because the null path is unguarded.' + buildReplyFooter('bot@co.com', 'claude-haiku-4-5-20251001')

function comment(id: number, content: string, publishedDate: string, author = 'Dev One', parentCommentId = 0) {
  return { id, content, author: { displayName: author }, parentCommentId, publishedDate }
}

function makeAdapter(): AzureDevOpsAdapter {
  const a = new AzureDevOpsAdapter('https://dev.azure.com', 'org', 'proj', 'pat')
  a.setRepoSlug('repo')
  return a
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'warn').mockImplementation(() => {})   // silence the WIP banner
})

// --- Auth selection --------------------------------------------------------

describe('auth header — Bearer (zero-PAT) vs Basic PAT', () => {
  const authOf = () => (axios.create as any).mock.calls.at(-1)[0].headers.Authorization

  it('uses Bearer when an access token is provided', () => {
    new AzureDevOpsAdapter('https://dev.azure.com', 'org', 'proj', '', 'oauth-tok')
    expect(authOf()).toBe('Bearer oauth-tok')
  })

  it('uses Basic base64(":{PAT}") when only a PAT is provided', () => {
    new AzureDevOpsAdapter('https://dev.azure.com', 'org', 'proj', 'mypat', '')
    expect(authOf()).toBe('Basic ' + Buffer.from(':mypat').toString('base64'))
  })

  it('prefers the access token when both are set', () => {
    new AzureDevOpsAdapter('https://dev.azure.com', 'org', 'proj', 'mypat', 'oauth-tok')
    expect(authOf()).toBe('Bearer oauth-tok')
  })
})

describe('validateAzureConfig — org, project, and at least one credential', () => {
  beforeEach(() => {
    config.azure.org = 'o'
    config.azure.project = 'p'
    config.azure.pat = ''
    config.azure.accessToken = ''
  })

  it('throws when neither PAT nor access token is set', () => {
    expect(() => validateAzureConfig()).toThrow(/AZURE_PAT or AZURE_ACCESS_TOKEN/)
  })

  it('passes with only a PAT', () => {
    config.azure.pat = 'x'
    expect(() => validateAzureConfig()).not.toThrow()
  })

  it('passes with only an access token', () => {
    config.azure.accessToken = 'x'
    expect(() => validateAzureConfig()).not.toThrow()
  })
})

// --- PR info ---------------------------------------------------------------

describe('getPullRequestInfo', () => {
  it('strips refs/heads/ and reads the source commit + author', async () => {
    clientMock.get.mockResolvedValue({ data: PR })

    const info = await makeAdapter().getPullRequestInfo('42')

    expect(info).toEqual({
      id: '42',
      title: 'Add feature',
      description: 'Does things',
      author: 'Dev One',
      sourceBranch: 'feature/x',
      targetBranch: 'main',
      sourceCommit: 'HEAD',
      targetCommit: 'BASE',
    })
  })

  it('throws instead of returning an empty source commit', async () => {
    clientMock.get.mockResolvedValue({ data: { ...PR, lastMergeSourceCommit: undefined } })

    await expect(makeAdapter().getPullRequestInfo('42')).rejects.toThrow(/lastMergeSourceCommit/)
  })
})

// --- Changed files ---------------------------------------------------------

describe('getChangedFiles', () => {
  it('maps change types to status and drops folder/tree entries', async () => {
    clientMock.get.mockImplementation(routeGet)

    const files = await makeAdapter().getChangedFiles('42')

    expect(files).toEqual([
      { path: 'src/app.ts', status: 'modified' },
      { path: 'src/new.ts', status: 'added' },
      { path: 'src/old.ts', status: 'deleted' },
      { path: 'src/b.ts', status: 'renamed' },
      { path: 'package-lock.json', status: 'added' },
    ])
  })
})

// --- Diff reconstruction (the crux) ----------------------------------------

describe('getDiff — reconstructed unified diff is parser-compatible', () => {
  it('emits git-style headers for add/edit/delete/rename', async () => {
    clientMock.get.mockImplementation(routeGet)

    const diff = await makeAdapter().getDiff('42')

    expect(diff).toContain('diff --git a/src/app.ts b/src/app.ts')
    // add → old side is /dev/null, new side present
    expect(diff).toContain('diff --git a/src/new.ts b/src/new.ts')
    expect(diff).toContain('--- /dev/null')
    expect(diff).toContain('+++ b/src/new.ts')
    // delete → new side is /dev/null
    expect(diff).toContain('diff --git a/src/old.ts b/src/old.ts')
    expect(diff).toContain('+++ /dev/null')
    // rename → a/<old> b/<new>
    expect(diff).toContain('diff --git a/src/a.ts b/src/b.ts')
    // real hunk header shape
    expect(diff).toMatch(/@@ -\d+,\d+ \+\d+,\d+ @@/)
  })

  it('feeds filterDiff (lockfile stripped) and scanTodos (TODO at correct line)', async () => {
    clientMock.get.mockImplementation(routeGet)

    const diff = await makeAdapter().getDiff('42')

    // countChangedLines sees every +/- line across all reconstructed sections
    expect(countChangedLines(diff)).toBe(8)

    // filterDiff must recognize the `diff --git a/…` header and strip the lockfile section
    const { filtered, removedCount } = filterDiff(diff, ['package-lock.json'])
    expect(removedCount).toBe(1)
    expect(filtered).not.toContain('package-lock.json')
    expect(filtered).toContain('src/app.ts')

    // scanTodos must track the new-file line number through the reconstructed hunk header
    const todos = scanTodos(diff)
    expect(todos).toEqual([{ file: 'src/new.ts', line: 2, text: 'TODO: wire this up' }])
  })
})

describe('getDiff — old side is the merge base (commonCommit), not the target tip', () => {
  // Live Azure echoes the requested base (target tip) as baseCommit and reports the merge base as commonCommit.
  const files: Record<string, string> = {
    '/src/app.ts@COMMON': 'const a = 1\nconst b = 2\n',
    '/src/app.ts@BASE': 'const a = 1\nconst b = 2\nconst moved = true\n',
    '/src/app.ts@HEAD': 'const a = 1\nconst b = 20\n',
    '/src/old.ts@BASE': 'export const gone = true\n',
    '/src/a.ts@BASE': "export const name = 'a'\n",
    '/src/old.ts@COMMON': 'export const gone = true\n',
    '/src/a.ts@COMMON': "export const name = 'a'\n",
    '/src/b.ts@HEAD': "export const name = 'b'\n",
  }
  const changes = [
    { item: { path: '/src/app.ts', gitObjectType: 'blob' }, changeType: 'edit' },
    { item: { path: '/src/old.ts', gitObjectType: 'blob' }, changeType: 'delete' },
    { item: { path: '/src/b.ts', gitObjectType: 'blob', originalPath: '/src/a.ts' }, changeType: 'rename' },
  ]
  function route(diff: Record<string, unknown>) {
    return (url: string, cfg: any = {}) => {
      if (url.includes('/diffs/commits')) return Promise.resolve({ data: { targetCommit: 'HEAD', allChangesIncluded: true, changes, ...diff } })
      if (url.includes('/items')) {
        const key = `${cfg.params.path}@${cfg.params['versionDescriptor.version']}`
        return key in files ? Promise.resolve({ data: files[key] }) : Promise.reject({ isAxiosError: true, response: { status: 404 } })
      }
      return Promise.resolve({ data: PR })
    }
  }
  const versionsFetched = () => clientMock.get.mock.calls.filter(c => c[0].includes('/items')).map(c => c[1].params['versionDescriptor.version'])

  it('reads edit, delete and rename old sides at commonCommit', async () => {
    clientMock.get.mockImplementation(route({ baseCommit: 'BASE', commonCommit: 'COMMON' }))
    const diff = await makeAdapter().getDiff('42')
    expect(diff).toContain('-const b = 2\n+const b = 20')
    expect(diff).not.toContain('moved')
    expect(diff).toContain('diff --git a/src/old.ts b/src/old.ts')
    expect(diff).toContain('diff --git a/src/a.ts b/src/b.ts')
    expect(versionsFetched()).not.toContain('BASE')
  })

  it('falls back to baseCommit when the response has no commonCommit', async () => {
    clientMock.get.mockImplementation(route({ baseCommit: 'COMMON' }))
    const diff = await makeAdapter().getDiff('42')
    expect(diff).toContain('-const b = 2\n+const b = 20')
    expect(versionsFetched()).not.toContain('BASE')
  })

  it('is a no-op when commonCommit equals baseCommit', async () => {
    clientMock.get.mockImplementation(route({ baseCommit: 'COMMON', commonCommit: 'COMMON' }))
    const withCommon = await makeAdapter().getDiff('42')
    clientMock.get.mockImplementation(route({ baseCommit: 'COMMON' }))
    expect(await makeAdapter().getDiff('42')).toBe(withCommon)
  })

  it('getCommitDiff (two-dot) keeps reading the old side at baseCommit', async () => {
    clientMock.get.mockImplementation(route({ baseCommit: 'BASE', commonCommit: 'COMMON' }))
    await makeAdapter().getCommitDiff('0'.repeat(40), '1'.repeat(40))
    expect(versionsFetched()).toContain('BASE')
    expect(versionsFetched()).not.toContain('COMMON')
  })
})

describe('getCommitDiff — two-dot diff between arbitrary commits', () => {
  it('reconstructs a diff without needing PR metadata', async () => {
    clientMock.get.mockImplementation(routeGet)

    const diff = await makeAdapter().getCommitDiff('BASE', 'HEAD')

    expect(diff).toContain('diff --git a/src/app.ts b/src/app.ts')
    expect(countChangedLines(diff)).toBe(8)
  })
})

describe('getCommitDiff — resolving the abbreviated footer commit', () => {
  const OLD = 'aabbcc112233' + '4'.repeat(28)
  const NEWER = 'ffeedd998877' + '6'.repeat(28)
  const FIRST = '0123456789ab' + '5'.repeat(28)
  const ITEMS = Array(7).fill('/items')

  function routeDelta(commits: string[], iterations: string[] | Error) {
    return (url: string, cfg: any = {}): Promise<any> => {
      if (url.endsWith('/iterations')) {
        if (iterations instanceof Error) return Promise.reject(iterations)
        return Promise.resolve({ data: { value: iterations.map(commitId => ({ sourceRefCommit: { commitId } })) } })
      }
      if (url.endsWith('/commits') && !url.includes('/diffs/')) {
        return Promise.resolve({ data: { value: commits.map(commitId => ({ commitId })) } })
      }
      return routeGet(url, cfg)
    }
  }

  async function adapterAfterPrInfo(commits: string[], iterations: string[] | Error): Promise<AzureDevOpsAdapter> {
    clientMock.get.mockImplementation(routeDelta(commits, iterations))
    const a = makeAdapter()
    await a.getPullRequestInfo('42')   // as the FSM does before any delta
    clientMock.get.mockClear()
    return a
  }

  const requested = () => clientMock.get.mock.calls.map(([url]) => String(url).replace('/repositories/repo', ''))
  const diffBase = () => clientMock.get.mock.calls.find(([url]) => String(url).includes('/diffs/commits'))?.[1].params.baseVersion

  it('prefix among reachable commits: same requests as before, no iterations call', async () => {
    const a = await adapterAfterPrInfo([NEWER, OLD], [FIRST, OLD])

    const diff = await a.getCommitDiff(OLD.slice(0, 12), 'HEAD')

    expect(requested()).toEqual(['/commits', '/diffs/commits', ...ITEMS])
    expect(diffBase()).toBe(OLD)
    expect(countChangedLines(diff)).toBe(8)
  })

  it('prefix rebased away: resolved from the PR iterations, then diffed', async () => {
    const a = await adapterAfterPrInfo([NEWER], [FIRST, OLD, NEWER])

    const diff = await a.getCommitDiff(OLD.slice(0, 12), 'HEAD')

    expect(requested()).toEqual(['/commits', '/pullRequests/42/iterations', '/diffs/commits', ...ITEMS])
    expect(diffBase()).toBe(OLD)
    expect(countChangedLines(diff)).toBe(8)
  })

  it('prefix found nowhere: throws as before, no diff fetched', async () => {
    const a = await adapterAfterPrInfo([NEWER], [FIRST, NEWER])

    await expect(a.getCommitDiff(OLD.slice(0, 12), 'HEAD')).rejects.toThrow(/cannot resolve abbreviated commit aabbcc112233/)
    expect(requested()).toEqual(['/commits', '/pullRequests/42/iterations'])
  })

  it('iterations call failing: throws as before, no diff fetched', async () => {
    const a = await adapterAfterPrInfo([NEWER], Object.assign(new Error('Request failed with status code 403'), { isAxiosError: true }))

    await expect(a.getCommitDiff(OLD.slice(0, 12), 'HEAD')).rejects.toThrow(/cannot resolve abbreviated commit aabbcc112233.*status code 403/)
    expect(requested()).toEqual(['/commits', '/pullRequests/42/iterations'])
  })
})

describe('blob 404 on a file the change list says exists', () => {
  function routeMissing(missingKey: string) {
    return (url: string, cfg: any = {}): Promise<any> => {
      if (url.includes('/items') && `${cfg.params.path}@${cfg.params['versionDescriptor.version']}` === missingKey) {
        return Promise.reject({ isAxiosError: true, response: { status: 404 } })
      }
      return routeGet(url, cfg)
    }
  }

  it('fails the delta, so the FSM falls back instead of marking a head with a dropped file', async () => {
    clientMock.get.mockImplementation(routeMissing('/src/app.ts@HEAD'))

    await expect(makeAdapter().getCommitDiff('BASE', 'HEAD')).rejects.toThrow(/src\/app\.ts .*404/)
  })

  it('still skips the file on the full PR diff, as before', async () => {
    clientMock.get.mockImplementation(routeMissing('/src/app.ts@HEAD'))

    const diff = await makeAdapter().getDiff('42')

    expect(diff).not.toContain('src/app.ts')
    expect(diff).toContain('diff --git a/src/new.ts b/src/new.ts')
  })
})

describe('combined change types are matched as whole tokens', () => {
  function routeChanges(changes: any[]) {
    return (url: string, cfg: any = {}): Promise<any> =>
      url.includes('/diffs/commits') ? Promise.resolve({ data: { ...COMMIT_DIFF, changes } }) : routeGet(url, cfg)
  }

  it('edit+rename is a rename; delete+sourceRename and a lone sourceRename are deletes', async () => {
    clientMock.get.mockImplementation(routeChanges([
      { item: { path: '/src/b.ts', gitObjectType: 'blob', originalPath: '/src/a.ts' }, changeType: 'edit, rename' },
      { item: { path: '/src/a.ts', gitObjectType: 'blob' }, changeType: 'delete, sourceRename' },
      { item: { path: '/src/old.ts', gitObjectType: 'blob' }, changeType: 'sourceRename' },
    ]))

    const files = await makeAdapter().getChangedFiles('42')

    expect(files).toEqual([
      { path: 'src/b.ts', status: 'renamed' },
      { path: 'src/a.ts', status: 'deleted' },
      { path: 'src/old.ts', status: 'deleted' },
    ])
  })

  it('a "delete, sourceRename" entry beside its rename keeps the delta instead of 404ing on the old path', async () => {
    clientMock.get.mockImplementation(routeChanges([
      { item: { path: '/src/a.ts', gitObjectType: 'blob' }, changeType: 'delete, sourceRename' },
      { item: { path: '/src/b.ts', gitObjectType: 'blob', originalPath: '/src/a.ts' }, changeType: 'rename' },
    ]))

    const diff = await makeAdapter().getCommitDiff('BASE', 'HEAD')

    expect(diff).toContain('diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ /dev/null')
    expect(diff).toContain('diff --git a/src/a.ts b/src/b.ts')
  })
})

// --- File content ----------------------------------------------------------

describe('getFileContent / getRepoFileContent', () => {
  it('requests the item at a commit version and returns raw text', async () => {
    clientMock.get.mockResolvedValue({ data: 'file body' })

    const out = await makeAdapter().getFileContent('src/x.ts', 'SHA')

    expect(out).toBe('file body')
    const [, config] = clientMock.get.mock.calls[0]
    expect(config.params).toMatchObject({
      path: '/src/x.ts',
      'versionDescriptor.version': 'SHA',
      'versionDescriptor.versionType': 'commit',
    })
  })

  it('getRepoFileContent hits the default branch (no version descriptor) and returns null on 404', async () => {
    clientMock.get.mockResolvedValueOnce({ data: 'instructions' })
    const found = await makeAdapter().getRepoFileContent('.agent-review-instructions.md')
    expect(found).toBe('instructions')
    const [, config] = clientMock.get.mock.calls[0]
    expect(config.params).toEqual({ path: '/.agent-review-instructions.md' })

    clientMock.get.mockRejectedValueOnce({ isAxiosError: true, response: { status: 404 } })
    const missing = await makeAdapter().getRepoFileContent('nope.md')
    expect(missing).toBeNull()
  })
})

// --- Agent review detection via thread listing -----------------------------

describe('getPreviousReviewComments — footer-based detection over threads', () => {
  it('returns only comments carrying the real agent footer, keyed by threadId:commentId', async () => {
    clientMock.get.mockResolvedValue({
      data: {
        value: [
          { id: 10, comments: [comment(1, REVIEW_BODY, '2026-07-01T10:00:00Z', 'Review Bot')] },
          { id: 11, comments: [comment(1, 'Reviewed by me, LGTM', '2026-07-01T11:00:00Z')] },
        ],
      },
    })

    const reviews = await makeAdapter().getPreviousReviewComments('42')

    expect(reviews.map(r => r.id)).toEqual(['10:1'])
  })
})

// --- Reply walking (no self-reply loops) -----------------------------------

describe('getRepliesToReviewComments — same-thread replies, composite IDs', () => {
  const base = [
    comment(1, REVIEW_BODY, '2026-07-01T10:00:00Z', 'Review Bot'),
    comment(2, 'Why is this HIGH severity?', '2026-07-01T11:00:00Z', 'Dev One', 1),
    comment(3, AGENT_REPLY_BODY, '2026-07-01T12:00:00Z', 'Review Bot', 1),
  ]
  const threadData = (comments: any[]) => ({ data: { value: [{ id: 10, comments }] } })

  it('never returns the agent own reply as unanswered', async () => {
    clientMock.get.mockResolvedValue(threadData(base))

    const { replies, agentReplyCount } = await makeAdapter().getRepliesToReviewComments('42', ['10:1'])

    expect(agentReplyCount).toBe(1)
    expect(replies).toEqual([])
  })

  it('returns only human replies newer than the latest agent reply', async () => {
    clientMock.get.mockResolvedValue(threadData([...base, comment(4, 'One more question', '2026-07-01T13:00:00Z', 'Dev One', 1)]))

    const { replies } = await makeAdapter().getRepliesToReviewComments('42', ['10:1'])

    expect(replies.map(r => r.id)).toEqual(['10:4'])
  })

  it('returns unanswered human replies when the agent has not replied yet', async () => {
    clientMock.get.mockResolvedValue(threadData([base[0], base[1]]))

    const { replies, agentReplyCount } = await makeAdapter().getRepliesToReviewComments('42', ['10:1'])

    expect(agentReplyCount).toBe(0)
    expect(replies.map(r => r.id)).toEqual(['10:2'])
  })

  it('ignores a deleted agent-reply tombstone, so the human reply stays unanswered', async () => {
    clientMock.get.mockResolvedValue(threadData([
      base[0], base[1],
      { ...comment(4, AGENT_REPLY_BODY, '2026-07-01T12:00:00Z', 'Review Bot', 1), isDeleted: true },
    ]))

    const { replies, agentReplyCount } = await makeAdapter().getRepliesToReviewComments('42', ['10:1'])

    expect(agentReplyCount).toBe(0)
    expect(replies.map(r => r.id)).toEqual(['10:2'])
  })

  it('includeAnswered returns the full discussion with agent replies labeled', async () => {
    clientMock.get.mockResolvedValue(threadData(base))

    const { replies } = await makeAdapter().getRepliesToReviewComments('42', ['10:1'], true)

    expect(replies.map(r => r.author)).toEqual(['Dev One', 'Agent (prior reply)'])
  })
})

// --- Posting ---------------------------------------------------------------

describe('postComment / postReply request shapes', () => {
  it('postComment opens a new thread', async () => {
    clientMock.post.mockResolvedValue({ data: {} })

    await makeAdapter().postComment('42', 'hello world')

    const [url, body] = clientMock.post.mock.calls[0]
    expect(url).toContain('/pullRequests/42/threads')
    expect(body).toEqual({ comments: [{ parentCommentId: 0, content: 'hello world', commentType: 1 }] })
    expect(body).not.toHaveProperty('status')
  })

  it('postReply splits the composite id into thread + parent comment', async () => {
    clientMock.post.mockResolvedValue({ data: {} })

    await makeAdapter().postReply('42', '10:5', 'the answer')

    const [url, body] = clientMock.post.mock.calls[0]
    expect(url).toContain('/pullRequests/42/threads/10/comments')
    expect(body).toEqual({ content: 'the answer', parentCommentId: 5, commentType: 1 })
  })
})

describe('postComment / postReply return the thread url', () => {
  it('postComment links the new thread from the response id', async () => {
    clientMock.post.mockResolvedValue({ data: { id: 31 } })
    const r = await makeAdapter().postComment('42', 'review')
    expect(r).toEqual({ url: expect.stringMatching(/\/pullrequest\/42\?discussionId=31$/) })
  })

  it('postComment returns no url without a thread id', async () => {
    clientMock.post.mockResolvedValue({ data: {} })
    expect(await makeAdapter().postComment('42', 'review')).toBeUndefined()
  })

  it('encodes org, project and repo in the url', async () => {
    clientMock.post.mockResolvedValue({ data: { id: 3 } })
    const a = new AzureDevOpsAdapter('https://dev.azure.com', 'my org', 'my proj', 'pat')
    a.setRepoSlug('my repo')
    expect(await a.postComment('42', 'review')).toEqual({ url: 'https://dev.azure.com/my%20org/my%20proj/_git/my%20repo/pullrequest/42?discussionId=3' })
  })

  it('postReply links the parent thread', async () => {
    clientMock.post.mockResolvedValue({ data: {} })
    const r = await makeAdapter().postReply('42', '10:5', 'answer')
    expect(r).toEqual({ url: expect.stringMatching(/\/pullrequest\/42\?discussionId=10$/) })
  })
})

describe('getRepliesToReviewComments — authorId', () => {
  const withAuthor = (author: object) => ({ ...comment(2, 'q', '2026-07-01T11:00:00Z', 'Ann', 1), author })
  const fetchReply = async (author: object) => {
    clientMock.get.mockResolvedValue({ data: { value: [{ id: 10, comments: [comment(1, REVIEW_BODY, '2026-07-01T10:00:00Z', 'Review Bot'), withAuthor(author)] }] } })
    return (await makeAdapter().getRepliesToReviewComments('42', ['10:1'])).replies[0]
  }

  it('uses the comment author id', async () => {
    expect((await fetchReply({ displayName: 'Ann', id: 'guid-1' })).authorId).toBe('guid-1')
  })

  it('leaves authorId absent when the payload has no id', async () => {
    const reply = await fetchReply({ displayName: 'Ann' })
    expect('authorId' in reply).toBe(false)
    expect(reply.author).toBe('Ann')
  })
})
