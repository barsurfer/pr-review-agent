import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { AxiosInstance } from 'axios'
import { createVcsClients } from '../http-retry.js'
import { AzureDevOpsAdapter } from '../azure.js'
import { BitbucketAdapter } from '../bitbucket.js'
import { GitHubAdapter } from '../github.js'
import { PrTooLargeError } from '../adapter.js'

const { clientMock } = vi.hoisted(() => {
  process.env.ANTHROPIC_API_KEY ??= 'test-key'
  return { clientMock: { get: vi.fn(), post: vi.fn(), patch: vi.fn() } }
})

vi.mock('axios', () => ({
  default: {
    create: vi.fn(() => clientMock),
    isAxiosError: (e: any) => Boolean(e && e.isAxiosError),
  },
}))

const httpError = (status: number, headers: Record<string, string> = {}, method = 'get') =>
  Object.assign(new Error(`Request failed with status code ${status}`), { isAxiosError: true, config: { method, url: '/x?token=1' }, response: { status, headers } })

beforeEach(() => {
  vi.resetAllMocks()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

describe('createVcsClients', () => {
  const setup = () => {
    const raw = { get: vi.fn(), post: vi.fn(), patch: vi.fn() }
    const sleep = vi.fn(async (_ms: number) => {})
    return { raw, sleep, c: createVcsClients(raw as unknown as AxiosInstance, 'test', { sleep }) }
  }

  it('resends a GET after 429 and honours Retry-After', async () => {
    const { raw, sleep, c } = setup()
    raw.get.mockRejectedValueOnce(httpError(429, { 'retry-after': '5' })).mockResolvedValue({ data: 'ok' })
    expect(await c.required.get('/a')).toEqual({ data: 'ok' })
    expect(sleep.mock.calls).toEqual([[5000]])
  })

  it('resends a GET after a 5xx', async () => {
    const { raw, sleep, c } = setup()
    raw.get.mockRejectedValueOnce(httpError(503)).mockResolvedValue({ data: 'ok' })
    expect(await c.required.get('/a')).toEqual({ data: 'ok' })
    expect(sleep.mock.calls).toEqual([[3000]])
  })

  it('does not resend a POST or PATCH after a 5xx, but does after a 429', async () => {
    const { raw, sleep, c } = setup()
    raw.post.mockRejectedValue(httpError(500, {}, 'post'))
    raw.patch.mockRejectedValueOnce(httpError(429, { 'retry-after': '1' }, 'patch')).mockRejectedValueOnce(httpError(502, {}, 'patch'))
    await expect(c.required.post('/a', {})).rejects.toBeTruthy()
    await expect(c.required.patch('/a', {})).rejects.toBeTruthy()
    expect(raw.post).toHaveBeenCalledTimes(1)
    expect(raw.patch).toHaveBeenCalledTimes(2)
    expect(sleep.mock.calls).toEqual([[1000]])
  })

  it('keeps the required, optional and merge-check budgets apart', async () => {
    const { raw, sleep, c } = setup()
    const limited = () => httpError(429, { 'retry-after': '30' })
    raw.get.mockRejectedValue(limited())
    await expect(c.optional.get('/a')).rejects.toBeTruthy()
    await expect(c.optional.get('/b')).rejects.toBeTruthy()
    await expect(c.mergeCheck.get('/c')).rejects.toBeTruthy()
    sleep.mockClear()
    raw.get.mockRejectedValueOnce(limited()).mockResolvedValue({ data: 'ok' })
    expect(await c.required.get('/d')).toEqual({ data: 'ok' })
    expect(sleep.mock.calls).toEqual([[30000]])
  })

  it('without lookupRetry the found-file client is the optional one', () => {
    const raw = { get: vi.fn() }
    const c = createVcsClients(raw as unknown as AxiosInstance, 'test', { lookupRetry: false })
    expect(c.foundFile).toBe(c.optional)
    expect(createVcsClients(raw as unknown as AxiosInstance, 'test').foundFile).not.toBe(c.optional)
  })
})

describe('Azure retries', () => {
  const makeAdapter = () => {
    const a = new AzureDevOpsAdapter('https://dev.azure.com', 'org', 'proj', 'pat')
    a.setRepoSlug('repo')
    return a
  }
  const PR = { data: { pullRequestId: 7, title: 'T', createdBy: {}, sourceRefName: 'refs/heads/f', targetRefName: 'refs/heads/main', lastMergeSourceCommit: { commitId: 'h' } } }

  it('retries a 429 with Retry-After on a required read, then succeeds', async () => {
    vi.useFakeTimers()
    clientMock.get.mockRejectedValueOnce(httpError(429, { 'retry-after': '2' })).mockResolvedValue(PR)
    const p = makeAdapter().getPullRequestInfo('7')
    await vi.advanceTimersByTimeAsync(2000)
    expect((await p).id).toBe('7')
    expect(clientMock.get).toHaveBeenCalledTimes(2)
  })

  it('retries a 5xx on a GET', async () => {
    vi.useFakeTimers()
    clientMock.get.mockRejectedValueOnce(httpError(503)).mockResolvedValue(PR)
    const p = makeAdapter().getPullRequestInfo('7')
    await vi.advanceTimersByTimeAsync(3000)
    await p
    expect(clientMock.get).toHaveBeenCalledTimes(2)
  })

  it('does not retry a 5xx on a POST or PATCH, so an uncertain create stays uncertain', async () => {
    clientMock.post.mockRejectedValue(httpError(502, {}, 'post'))
    clientMock.patch.mockRejectedValue(httpError(500, {}, 'patch'))
    const a = makeAdapter()
    await expect(a.postTopLevelComment('7', 'x')).rejects.toMatchObject({ response: { status: 502 } })
    await expect(a.editComment('7', '1:2', 'x')).rejects.toMatchObject({ response: { status: 500 } })
    expect(clientMock.post).toHaveBeenCalledTimes(1)
    expect(clientMock.patch).toHaveBeenCalledTimes(1)
  })

  it('retries a 429 on a POST', async () => {
    vi.useFakeTimers()
    clientMock.post.mockRejectedValueOnce(httpError(429, { 'retry-after': '1' }, 'post')).mockResolvedValue({ data: { id: 1, comments: [{ id: 1 }] } })
    const p = makeAdapter().postTopLevelComment('7', 'x')
    await vi.advanceTimersByTimeAsync(1000)
    expect((await p).id).toBe('1:1')
  })

  it('gives the lookup and the merge check small budgets of their own', async () => {
    vi.useFakeTimers()
    const a = makeAdapter()
    // 40 s fits the 180 s required budget but not the 30 s optional one.
    clientMock.get.mockRejectedValue(httpError(429, { 'retry-after': '40' }))
    await expect(a.getRepoFileContent('x.md')).rejects.toBeTruthy()
    await expect(a.getRepoFileContent('x.md', 'main', { found: true })).rejects.toBeTruthy()
    await expect(a.getCommitParents('a'.repeat(40))).rejects.toBeTruthy()
    expect(clientMock.get).toHaveBeenCalledTimes(3)

    clientMock.get.mockReset()
    clientMock.get.mockRejectedValueOnce(httpError(429, { 'retry-after': '40' })).mockResolvedValue(PR)
    const p = a.getPullRequestInfo('7')
    await vi.advanceTimersByTimeAsync(40_000)
    await p
    expect(clientMock.get).toHaveBeenCalledTimes(2)
  })
})

describe('GitHub retries', () => {
  const makeAdapter = () => {
    const a = new GitHubAdapter('https://api.github.com', 'org', 'token')
    a.setRepoSlug('repo')
    return a
  }
  const PR = { data: { number: 7, title: 'T', user: { login: 'a' }, head: { ref: 'f', sha: 'h' }, base: { ref: 'main' } } }

  it('retries a 429 with Retry-After on a required read', async () => {
    vi.useFakeTimers()
    clientMock.get.mockRejectedValueOnce(httpError(429, { 'retry-after': '2' })).mockResolvedValue(PR)
    const p = makeAdapter().getPullRequestInfo('7')
    await vi.advanceTimersByTimeAsync(2000)
    expect((await p).id).toBe('7')
  })

  it('retries a 5xx on a GET', async () => {
    vi.useFakeTimers()
    clientMock.get.mockRejectedValueOnce(httpError(500)).mockResolvedValue(PR)
    const p = makeAdapter().getPullRequestInfo('7')
    await vi.advanceTimersByTimeAsync(3000)
    await p
    expect(clientMock.get).toHaveBeenCalledTimes(2)
  })

  it('does not retry a 5xx on a POST', async () => {
    clientMock.post.mockRejectedValue(httpError(500, {}, 'post'))
    await expect(makeAdapter().postComment('7', 'x')).rejects.toMatchObject({ response: { status: 500 } })
    expect(clientMock.post).toHaveBeenCalledTimes(1)
  })

  it('does not retry the oversized-diff compare timeout', async () => {
    const timeout = Object.assign(new Error('timeout of 120000ms exceeded'), { isAxiosError: true, code: 'ECONNABORTED', config: { method: 'get', url: '/compare' } })
    clientMock.get
      .mockRejectedValueOnce(httpError(406))
      .mockResolvedValueOnce({ data: { changed_files: 10, state: 'open', base: { ref: 'main', sha: 'b' }, head: { sha: 'h' } } })
      .mockRejectedValueOnce(timeout)
    await expect(makeAdapter().getDiff('7')).rejects.toBeInstanceOf(PrTooLargeError)
    expect(clientMock.get).toHaveBeenCalledTimes(3)
  })
})

describe('Azure identity lookup budget', () => {
  it('exhausts only its own budget, so a later required call keeps its retries', async () => {
    vi.useFakeTimers()
    const a = new AzureDevOpsAdapter('https://dev.azure.com', 'org', 'proj', 'pat')
    a.setRepoSlug('repo')
    clientMock.get.mockRejectedValue(httpError(429, { 'retry-after': '60' }))
    expect(await a.getAgentIdentity()).toEqual({ ids: [], names: [] })
    expect(clientMock.get).toHaveBeenCalledTimes(1)

    clientMock.get.mockReset()
    clientMock.get
      .mockRejectedValueOnce(httpError(429, { 'retry-after': '60' }))
      .mockRejectedValueOnce(httpError(429, { 'retry-after': '60' }))
      .mockResolvedValue({ data: { pullRequestId: 7, title: 'T', createdBy: {}, sourceRefName: 'refs/heads/f', targetRefName: 'refs/heads/main', lastMergeSourceCommit: { commitId: 'h' } } })
    const p = a.getPullRequestInfo('7')
    await vi.advanceTimersByTimeAsync(120_000)
    expect((await p).id).toBe('7')
    expect(clientMock.get).toHaveBeenCalledTimes(3)
  })
})

describe('Bitbucket identity lookup budget', () => {
  it('exhausts only its own budget, so a later required call keeps its retries', async () => {
    vi.useFakeTimers()
    const a = new BitbucketAdapter('https://api.bitbucket.org/2.0', 'ws', 'u', 't')
    a.setRepoSlug('repo')
    clientMock.get.mockRejectedValue(httpError(429, { 'retry-after': '60' }))
    expect(await a.getAgentIdentity()).toEqual({ ids: [], names: [] })
    expect(clientMock.get).toHaveBeenCalledTimes(1)

    clientMock.get.mockReset()
    clientMock.get
      .mockRejectedValueOnce(httpError(429, { 'retry-after': '60' }))
      .mockRejectedValueOnce(httpError(429, { 'retry-after': '60' }))
      .mockResolvedValue({ data: { id: 7, title: 'T', source: { branch: { name: 'f' }, commit: { hash: 'h' } }, destination: { branch: { name: 'main' } } } })
    const p = a.getPullRequestInfo('7')
    await vi.advanceTimersByTimeAsync(120_000)
    expect((await p).id).toBe('7')
    expect(clientMock.get).toHaveBeenCalledTimes(3)
  })
})

describe('Azure lookup kill switch', () => {
  const lookup = async (lookupRetry: boolean) => {
    vi.useFakeTimers()
    const a = new AzureDevOpsAdapter('https://dev.azure.com', 'org', 'proj', 'pat', '', false, undefined, '', lookupRetry)
    a.setRepoSlug('repo')
    clientMock.get.mockRejectedValueOnce(httpError(503)).mockResolvedValue({ data: 'prompt' })
    const p = a.getRepoFileContent('x.md').catch(e => e)
    await vi.advanceTimersByTimeAsync(3000)
    return { result: await p, calls: clientMock.get.mock.calls.length }
  }

  it('on: a 5xx on the lookup is retried', async () => {
    expect(await lookup(true)).toEqual({ result: 'prompt', calls: 2 })
  })

  it('off: the lookup is not retried', async () => {
    const { result, calls } = await lookup(false)
    expect(result).toMatchObject({ response: { status: 503 } })
    expect(calls).toBe(1)
  })
})

describe('GitHub delta compare budget', () => {
  it('falls back inside the short budget after a 5xx on compare', async () => {
    vi.useFakeTimers()
    const a = new GitHubAdapter('https://api.github.com', 'org', 'token')
    a.setRepoSlug('repo')
    clientMock.get.mockRejectedValue(httpError(503, { 'retry-after': '40' }))
    // 40 s fits the 180 s required budget but not the 30 s one, so it fails at once.
    await expect(a.getCommitDiff('a', 'b')).rejects.toMatchObject({ response: { status: 503 } })
    expect(clientMock.get).toHaveBeenCalledTimes(1)
  })
})
