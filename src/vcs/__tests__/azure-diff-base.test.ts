import { describe, it, expect, vi, beforeEach } from 'vitest'
import { PrTooLargeError } from '../adapter.js'
import { AzureDevOpsAdapter, buildUnifiedFilePatch, azureTargetMergeCheck } from '../azure.js'
import { FakeAzure, movedTarget, targetMerged, targetEditsPrFile, sha } from './azure-fake.js'
import { narrowTargetMergeDelta, headIsMergeOnReviewed } from '../../review/index.js'
import { config } from '../../config.js'
import { filterDiff, countChangedLines } from '../../review/parsers.js'

// Azure calls retry with real backoff; these fail-open cases need the final fallback, not the wait.
vi.mock('../http-retry.js', async importOriginal => {
  const m = await importOriginal<typeof import('../http-retry.js')>()
  const createVcsClients = ((...a: Parameters<typeof m.createVcsClients>) => m.createVcsClients(a[0], a[1], { ...a[2], sleep: async () => {} })) as typeof m.createVcsClients
  return { ...m, createVcsClients }
})

const { clientMock } = vi.hoisted(() => {
  process.env.ANTHROPIC_API_KEY ??= 'test-key'
  return { clientMock: { get: vi.fn(), post: vi.fn() } }
})

vi.mock('axios', () => ({
  default: {
    create: vi.fn(() => clientMock),
    isAxiosError: (e: any) => Boolean(e && e.isAxiosError),
  },
}))

function adapterFor(fake: FakeAzure, deltaIndex = true, pageSize?: number): AzureDevOpsAdapter {
  clientMock.get.mockImplementation(fake.get)
  const a = new AzureDevOpsAdapter('https://dev.azure.com', 'org', 'proj', 'pat', '', deltaIndex, pageSize)
  a.setRepoSlug('repo')
  return a
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

const lines = (tag: string, n: number): string => Array.from({ length: n }, (_, i) => `${tag} ${i}`).join('\n') + '\n'

describe('full PR diff old side is the merge base', () => {
  it('reads old blobs at commonCommit, not at the moved target tip', async () => {
    const { fake, m0, m1 } = movedTarget()
    const diff = await adapterFor(fake).getDiff('7')
    expect(fake.itemCalls.filter(c => c.path === 'A.ts').map(c => c.version).sort()).toEqual([m0, sha(2)].sort())
    expect(fake.itemCalls.some(c => c.version === m1)).toBe(false)
    expect(diff).toContain('+line 5 changed')
    expect(diff).not.toContain('main-a')
    expect(countChangedLines(diff)).toBe(2)
    expect(diff).not.toContain('B.ts')
  })

  it('falls back to baseCommit when the response has no commonCommit', async () => {
    const { fake, m1, f1 } = movedTarget()
    fake.omitCommonCommit = true
    await adapterFor(fake).getDiff('7')
    expect(fake.itemCalls.filter(c => c.path === 'A.ts').map(c => c.version).sort()).toEqual([m1, f1].sort())
  })

  it('is byte-identical to the content diff when the target did not move (commonCommit == baseCommit), with no index lines', async () => {
    const base = lines('line', 40)
    const m0 = sha(1), f1 = sha(2)
    const fake = new FakeAzure({ lastMergeSourceCommit: f1, lastMergeTargetCommit: m0 })
    const edited = base.replace('line 5', 'line 5 changed')
    fake.add(m0, [], { 'A.ts': base })
    fake.add(f1, [m0], { 'A.ts': edited })
    const diff = await adapterFor(fake).getDiff('7')
    expect(diff).toBe(buildUnifiedFilePatch('A.ts', 'A.ts', base, edited))
    expect(diff).not.toMatch(/^index /m)
  })

  it('keeps baseCommit for the two-dot delta (diffCommonCommit=false)', async () => {
    const { fake, f1, f3 } = targetMerged()
    await adapterFor(fake).getCommitDiff(f1, f3)
    expect(fake.diffCalls.at(-1)).toMatchObject({ baseVersion: f1, targetVersion: f3, diffCommonCommit: false })
    expect(fake.itemCalls.filter(c => c.path === 'A.ts').map(c => c.version).sort()).toEqual([f1, f3].sort())
  })

  it('reads a deleted file at the merge base even when the target edited it after the fork', async () => {
    const base = lines('line', 20)
    const m0 = sha(1), f1 = sha(2), m1 = sha(3)
    const fake = new FakeAzure({ lastMergeSourceCommit: f1, lastMergeTargetCommit: m1 })
    fake.add(m0, [], { 'A.ts': base, 'K.ts': base })
    fake.add(f1, [m0], { 'K.ts': base })
    fake.add(m1, [m0], { 'A.ts': lines('target', 30), 'K.ts': base })
    const diff = await adapterFor(fake).getDiff('7')
    expect(fake.itemCalls.filter(c => c.path === 'A.ts')).toEqual([{ path: 'A.ts', version: m0 }])
    expect(diff).toContain('-line 3')
    expect(diff).not.toContain('target')
  })

  it('reads a renamed file at its old path on the merge base and fetches nothing old for an add', async () => {
    const base = lines('line', 20)
    const m0 = sha(1), f1 = sha(2), m1 = sha(3)
    const fake = new FakeAzure({ lastMergeSourceCommit: f1, lastMergeTargetCommit: m1 })
    fake.add(m0, [], { 'A.ts': base })
    fake.add(f1, [m0], { 'A2.ts': base.replace('line 3', 'line 3 renamed'), 'N.ts': 'new\n' })
    fake.commits[f1].renamed = { 'A2.ts': 'A.ts' }
    fake.add(m1, [m0], { 'A.ts': lines('target', 30) })
    const diff = await adapterFor(fake).getDiff('7')
    expect(fake.itemCalls).toContainEqual({ path: 'A.ts', version: m0 })
    expect(fake.itemCalls.filter(c => c.path === 'N.ts').map(c => c.version)).toEqual([f1])
    expect(diff).toContain('diff --git a/A.ts b/A2.ts')
    expect(diff).toContain('+line 3 renamed')
  })

  it('collects every page and takes commonCommit from the first one', async () => {
    const { fake, m0 } = movedTarget()
    fake.pageSize = 1
    fake.withFolders = true
    await adapterFor(fake).getDiff('7')
    expect(fake.diffCalls.length).toBeGreaterThan(1)
    expect(fake.itemCalls.filter(c => c.path === 'A.ts').map(c => c.version)).toContain(m0)
  })
})

describe('index lines', () => {
  it('are added to the delta only when the target-merge check asked for them', async () => {
    const { fake, f1, f3 } = targetMerged()
    expect(await adapterFor(fake, false).getCommitDiff(f1, f3)).not.toMatch(/^index /m)
    expect(await adapterFor(fake, true).getCommitDiff(f1, f3)).toMatch(/^index [0-9a-f]{40}\.\.[0-9a-f]{40}$/m)
  })

  it('never reach the full PR diff the reviewer gets on a first review', async () => {
    const { fake } = movedTarget()
    expect(await adapterFor(fake, true).getDiff('7')).not.toMatch(/^index /m)
  })

  it('show zeros for the missing side of an add', () => {
    const add = buildUnifiedFilePatch(null, 'N.ts', '', 'x\n', { from: '0'.repeat(40), to: 'a'.repeat(40) })
    expect(add.split('\n')[1]).toBe(`index ${'0'.repeat(40)}..${'a'.repeat(40)}`)
  })
})

describe('getPullRequestInfo / getCommitParents / getPrDiffAt', () => {
  it('exposes the target tip for the target-merge check', async () => {
    const { fake, m1 } = movedTarget()
    expect((await adapterFor(fake).getPullRequestInfo('7')).targetCommit).toBe(m1)
  })

  it('returns parents in the order Azure gives them, ignoring anything that is not an id string', async () => {
    const { fake, f1, m1, f2 } = targetMerged()
    const a = adapterFor(fake)
    expect(await a.getCommitParents(f2)).toEqual([f1, m1])
    clientMock.get.mockResolvedValueOnce({ data: { parents: [{ commitId: 'x' }, 'y'] } })
    expect(await a.getCommitParents(f2)).toEqual(['y'])
    clientMock.get.mockResolvedValueOnce({ data: {} })
    expect(await a.getCommitParents(f2)).toEqual([])
  })

  it('getPrDiffAt is one diffs/commits call and no file fetch', async () => {
    const { fake, f1, m1 } = targetMerged()
    const diff = await adapterFor(fake).getPrDiffAt(f1, m1)
    expect(fake.diffCalls).toEqual([{ baseVersion: m1, targetVersion: f1, diffCommonCommit: true }])
    expect(fake.itemCalls).toEqual([])
    expect(diff).toMatch(/^diff --git a\/A\.ts b\/A\.ts\nindex [0-9a-f]{40}\.\.[0-9a-f]{40}\n--- a\/A\.ts\n\+\+\+ b\/A\.ts\n$/)
    expect(diff).not.toContain('C.ts')
  })

  it('getPrDiffAt resolves a 12-character head to the full id and caches the lookup', async () => {
    const { fake, f1, m1 } = targetMerged()
    const a = adapterFor(fake)
    await a.getPullRequestInfo('7')
    await a.getPrDiffAt(f1.slice(0, 12), m1)
    await a.getPrDiffAt(f1.slice(0, 12), m1)
    expect(fake.lookupCalls).toBe(1)
    expect(fake.diffCalls.every(c => c.baseVersion === m1 && c.targetVersion === f1)).toBe(true)
  })

  it('getPrDiffAt lists renames with their rename lines and deletes with a zero new blob', async () => {
    const base = lines('line', 20)
    const m0 = sha(1), f1 = sha(2)
    const fake = new FakeAzure({ lastMergeSourceCommit: f1, lastMergeTargetCommit: m0 })
    fake.add(m0, [], { 'A.ts': base, 'Z.ts': base })
    fake.add(f1, [m0], { 'A2.ts': base.replace('line 3', 'x') })
    fake.commits[f1].renamed = { 'A2.ts': 'A.ts' }
    const diff = await adapterFor(fake).getPrDiffAt(f1, m0)
    expect(diff).toContain('diff --git a/A.ts b/A2.ts')
    expect(diff).toContain('rename from A.ts\nrename to A2.ts')
    expect(diff).toMatch(/diff --git a\/Z\.ts b\/Z\.ts\nindex [0-9a-f]{40}\.\.0{40}\n--- a\/Z\.ts\n\+\+\+ \/dev\/null/)
  })

  it('getPrDiffAt fails when blob ids are missing so the check can fail open', async () => {
    const { fake, f1, m1 } = targetMerged()
    fake.omitBlobIds = true
    await expect(adapterFor(fake).getPrDiffAt(f1, m1)).rejects.toThrow(/no blob ids/)
  })
})

describe('target-merge check on Azure', () => {
  async function run(fake: FakeAzure, prior: string, head: string, target: string) {
    const a = adapterFor(fake)
    await a.getPullRequestInfo('7')
    const raw = await a.getCommitDiff(prior, head)
    const { filtered } = filterDiff(raw, [])
    const ctx: any = {
      adapter: a,
      prInfo: { targetCommit: target, sourceCommit: head },
      changedFiles: await a.getChangedFiles('7'),
    }
    fake.diffCalls.length = 0
    return { raw: filtered, ctx, narrowed: await narrowTargetMergeDelta(ctx, prior, head, filtered), a }
  }

  it('narrows a delta polluted by the target merge to the PR file', async () => {
    const { fake, f1, f3, m1 } = targetMerged()
    const { raw, narrowed, ctx } = await run(fake, f1, f3, m1)
    expect(raw).toContain('C.ts')
    expect(narrowed).toContain('A.ts')
    expect(narrowed).not.toContain('C.ts')
    expect(ctx.deltaBase).toBe(f1)
  })

  it('works with the 12-character base the review footer carries, using two diffs calls', async () => {
    const { fake, f1, f3, m1 } = targetMerged()
    const a = adapterFor(fake)
    await a.getPullRequestInfo('7')
    const raw = await a.getCommitDiff(f1, f3)
    const ctx: any = { adapter: a, prInfo: { targetCommit: m1, sourceCommit: f3 }, changedFiles: await a.getChangedFiles('7') }
    fake.diffCalls.length = 0
    const out = await narrowTargetMergeDelta(ctx, f1.slice(0, 12), f3, raw)
    expect(out).not.toContain('C.ts')
    expect(out).toContain('A.ts')
    expect(fake.diffCalls.map(c => c.targetVersion)).toEqual([f1, f3])
  })

  it('fails open instead of picking one of several commits that share the 12-character prefix', async () => {
    const x = sha(11)
    const y = x.slice(0, 12) + sha(12).slice(12)
    expect(x).not.toBe(y)
    const fake = new FakeAzure({ lastMergeSourceCommit: x, lastMergeTargetCommit: sha(1) })
    fake.add(sha(1), [], { 'A.ts': lines('line', 10) })
    fake.add(y, [sha(1)], { 'A.ts': lines('other', 10) })
    fake.add(x, [y], { 'A.ts': lines('line', 10).replace('line 1', 'z') })
    const a = adapterFor(fake)
    await a.getPullRequestInfo('7')
    await expect(a.getPrDiffAt(x.slice(0, 12), sha(1))).rejects.toThrow(/matches 2 commits/)
    expect(fake.diffCalls).toEqual([])
  })

  it('returns null when the merge touches no PR file', async () => {
    const { fake, f1, f2, m1 } = targetMerged()
    fake.pr.lastMergeSourceCommit = f2
    const { raw, narrowed } = await run(fake, f1, f2, m1)
    expect(raw).toContain('C.ts')
    expect(narrowed).toBeNull()
  })

  it('keeps a PR file the target edited outside the hunk context and never skips on it', async () => {
    const { fake, f1, f2, m1 } = targetEditsPrFile()
    const { raw, narrowed, ctx } = await run(fake, f1, f2, m1)
    expect(raw).toContain('D.ts')
    expect(narrowed).not.toBeNull()
    expect(narrowed).toContain('A.ts')
    expect(narrowed).not.toContain('D.ts')
    expect(ctx.mergeNarrowed).toBe(true)
  })

  it('does not mark merge-narrowed when the kept file is the PR authors own change', async () => {
    const { fake, f1, f3, m1 } = targetMerged()
    const { ctx } = await run(fake, f1, f3, m1)
    expect(ctx.mergeNarrowed).toBeUndefined()
  })

  it('narrows with a rename in the PR', async () => {
    const base = lines('line', 40)
    const m0 = sha(1), f1 = sha(2), m1 = sha(3), f2 = sha(4)
    const fake = new FakeAzure({ lastMergeSourceCommit: f2, lastMergeTargetCommit: m1 })
    fake.add(m0, [], { 'A.ts': base, 'C.ts': base })
    fake.add(f1, [m0], { 'A2.ts': base.replace('line 3', 'renamed'), 'C.ts': base })
    fake.commits[f1].renamed = { 'A2.ts': 'A.ts' }
    fake.add(m1, [m0], { 'A.ts': base, 'C.ts': lines('main', 30) })
    fake.add(f2, [f1, m1], { 'A2.ts': base.replace('line 3', 'renamed').replace('line 30', 'edited'), 'C.ts': lines('main', 30) })
    fake.commits[f2].renamed = { 'A2.ts': 'A.ts' }
    const { raw, narrowed } = await run(fake, f1, f2, m1)
    expect(raw).toContain('C.ts')
    expect(narrowed).not.toBeNull()
    expect(narrowed).toContain('A2.ts')
    expect(narrowed).not.toContain('C.ts')
  })

  it('compares against the current target when the PR was re-targeted between reviews', async () => {
    const { fake, f1, f3 } = targetMerged()
    const r1 = sha(30)
    fake.add(r1, [sha(1)], { 'A.ts': lines('line', 40), 'C.ts': lines('rel', 10) })
    const { narrowed } = await run(fake, f1, f3, r1)
    expect(fake.diffCalls.every(c => c.baseVersion === r1)).toBe(true)
    expect(narrowed).toContain('A.ts')
  })

  it('keeps the full delta after a squash-merge of the target, since the squash puts target files into the PR diff; merge-quiet stays off', async () => {
    const base = lines('line', 40)
    const m0 = sha(1), f1 = sha(2), m1 = sha(3), f2 = sha(4)
    const fake = new FakeAzure({ lastMergeSourceCommit: f2, lastMergeTargetCommit: m1 })
    const fA = base.replace('line 5', 'line 5 changed')
    fake.add(m0, [], { 'A.ts': base, 'C.ts': base })
    fake.add(f1, [m0], { 'A.ts': fA, 'C.ts': base })
    fake.add(m1, [m0], { 'A.ts': base, 'C.ts': lines('main-c', 50) })
    fake.add(f2, [f1], { 'A.ts': fA.replace('line 30', 'line 30 changed'), 'C.ts': lines('main-c', 50) })
    const { narrowed, ctx } = await run(fake, f1, f2, m1)
    expect(narrowed).toContain('C.ts')
    expect(ctx.mergeNarrowed).toBeUndefined()
    expect(await headIsMergeOnReviewed({ adapter: ctx.adapter, prInfo: { sourceCommit: f2 }, deltaBase: f1 } as any)).toBe(false)
  })

  describe('headIsMergeOnReviewed', () => {
    const check = (fake: FakeAzure, head: string, base: string) =>
      headIsMergeOnReviewed({ adapter: adapterFor(fake), prInfo: { sourceCommit: head }, deltaBase: base } as any)

    it('is true for a merge whose first parent is the reviewed commit, matched by its 12-character form', async () => {
      const { fake, f1, f2 } = targetMerged()
      expect(await check(fake, f2, f1.slice(0, 12))).toBe(true)
    })

    it('is false for a reversed merge (target first)', async () => {
      const { fake, f1, m1, f2 } = targetMerged()
      fake.commits[f2].parents = [m1, f1]
      expect(await check(fake, f2, f1.slice(0, 12))).toBe(false)
    })

    it('reads an octopus merge by its first parent', async () => {
      const { fake, f1, m1, f2 } = targetMerged()
      fake.add(sha(40), [], {})
      fake.commits[f2].parents = [f1, m1, sha(40)]
      expect(await check(fake, f2, f1)).toBe(true)
      fake.commits[f2].parents = [m1, sha(40), f1]
      expect(await check(fake, f2, f1)).toBe(false)
    })

    it('is false when the parents call fails', async () => {
      const { fake, f1, f2 } = targetMerged()
      const ctx: any = { adapter: adapterFor(fake), prInfo: { sourceCommit: f2 }, deltaBase: f1 }
      clientMock.get.mockImplementation(async () => { throw new Error('boom') })
      expect(await headIsMergeOnReviewed(ctx)).toBe(false)
    })
  })

  describe('fails open with the full delta', () => {
    const keep = async (mutate: (fake: FakeAzure) => void, prior?: (f1: string) => string) => {
      const { fake, f1, f3, m1 } = targetMerged()
      const a = adapterFor(fake)
      await a.getPullRequestInfo('7')
      const raw = await a.getCommitDiff(f1, f3)
      const ctx: any = { adapter: a, prInfo: { targetCommit: m1, sourceCommit: f3 }, changedFiles: await a.getChangedFiles('7') }
      fake.diffCalls.length = 0
      mutate(fake)
      expect(await narrowTargetMergeDelta(ctx, prior ? prior(f1) : f1, f3, raw)).toBe(raw)
    }

    it('when the first pinned diff is rejected', () => keep(fake => { fake.failDiffAt = 1 }))
    it('when the second pinned diff is rate limited', () => keep(fake => { fake.failDiffAt = 2 }))
    it('when blob ids are missing', () => keep(fake => { fake.omitBlobIds = true }))
    it('when the abbreviated base cannot be resolved', () => keep(fake => { fake.failCommitsLookup = true }, f1 => f1.slice(0, 12)))

    it('when the setting is off or the target tip is unknown', async () => {
      const { fake, f1, f3, m1 } = targetMerged()
      const a = adapterFor(fake)
      const raw = await a.getCommitDiff(f1, f3)
      const ctx: any = { adapter: a, prInfo: { targetCommit: undefined }, changedFiles: [{ path: 'A.ts', status: 'modified' }] }
      expect(await narrowTargetMergeDelta(ctx, f1, f3, raw)).toBe(raw)
      const prev = config.review.targetMergeCheck
      ;(config.review as any).targetMergeCheck = false
      try {
        ctx.prInfo.targetCommit = m1
        expect(await narrowTargetMergeDelta(ctx, f1, f3, raw)).toBe(raw)
      } finally {
        ;(config.review as any).targetMergeCheck = prev
      }
    })
  })

  it('keeps the full delta when the delta has no index lines (sameHead cannot prove the head)', async () => {
    const { fake, f1, f3, m1 } = targetMerged()
    const a = adapterFor(fake, false)
    await a.getPullRequestInfo('7')
    const raw = await a.getCommitDiff(f1, f3)
    const ctx: any = { adapter: a, prInfo: { targetCommit: m1, sourceCommit: f3 }, changedFiles: await a.getChangedFiles('7') }
    expect(await narrowTargetMergeDelta(ctx, f1, f3, raw)).toBe(raw)
  })
})

describe('pagination (live Azure omits allChangesIncluded on every page but the last)', () => {
  function bigMerge() {
    const base = lines('line', 20)
    const m0 = sha(1), f1 = sha(2), m1 = sha(3), f2 = sha(4)
    const fake = new FakeAzure({ lastMergeSourceCommit: f2, lastMergeTargetCommit: m1 })
    const f = (extra: Record<string, string>) => ({ 'A.ts': base, ...extra })
    fake.add(m0, [], f({ 'C1.ts': base, 'C2.ts': base, 'Z.ts': base }))
    fake.add(f1, [m0], { 'C1.ts': base, 'C2.ts': base, 'Z.ts': base, 'A.ts': base.replace('line 5', 'x') })
    fake.add(m1, [m0], f({ 'C1.ts': lines('t1', 9), 'C2.ts': lines('t2', 9), 'Z.ts': base }))
    fake.add(f2, [f1, m1], { 'A.ts': base.replace('line 5', 'x'), 'C1.ts': lines('t1', 9), 'C2.ts': lines('t2', 9), 'Z.ts': lines('author', 9) })
    return { fake, f1, f2, m1 }
  }

  it('reads every page of the delta and of the full diff', async () => {
    const { fake, f1, f2 } = bigMerge()
    fake.pageSize = 2
    const a = adapterFor(fake, true, 2)
    const delta = await a.getCommitDiff(f1, f2)
    expect(delta).toContain('Z.ts')
    expect(fake.diffCalls.length).toBeGreaterThan(1)
    expect(await a.getDiff('7')).toContain('A.ts')
    expect((await a.getChangedFiles('7')).length).toBeGreaterThan(0)
  })

  it('does not skip when the author file sits past the first page of a merge-heavy delta', async () => {
    const { fake, f1, f2, m1 } = bigMerge()
    fake.pageSize = 2
    const a = adapterFor(fake, true, 2)
    await a.getPullRequestInfo('7')
    const raw = await a.getCommitDiff(f1, f2)
    const ctx: any = { adapter: a, prInfo: { targetCommit: m1, sourceCommit: f2 }, changedFiles: await a.getChangedFiles('7') }
    const out = await narrowTargetMergeDelta(ctx, f1.slice(0, 12), f2, raw)
    expect(out).not.toBeNull()
    expect(out).toContain('Z.ts')
    expect(out).not.toContain('C1.ts')
  })

  it('throws at the page cap instead of returning a truncated list, so the check fails open', async () => {
    const { fake, f1, f2 } = bigMerge()
    fake.pageSize = 1
    fake.ignoreSkip = true
    const a = adapterFor(fake, true, 1)
    await expect(a.getCommitDiff(f1, f2)).rejects.toThrow(/pages/)
    await expect(a.getDiff('7')).rejects.toBeInstanceOf(PrTooLargeError)
    const ctx: any = { adapter: a, prInfo: { targetCommit: sha(3), sourceCommit: f2 }, changedFiles: [{ path: 'Q.ts', status: 'modified' }] }
    const raw = lines('x', 3)
    expect(await narrowTargetMergeDelta(ctx, f1, f2, raw)).toBe(raw)
  })

  it('stops on an empty page when the server never sends allChangesIncluded', async () => {
    const { fake, f1, f2 } = bigMerge()
    const orig = fake.get
    clientMock.get.mockImplementation(async (u: string, c: any) => {
      const r = await orig(u, c)
      if (u.includes('/diffs/commits')) delete r.data.allChangesIncluded
      if (u.includes('/diffs/commits') && Number(c.params.$skip) > 0) r.data.changes = []
      return r
    })
    const a = new AzureDevOpsAdapter('https://dev.azure.com', 'org', 'proj', 'pat', '', true)
    a.setRepoSlug('repo')
    expect(await a.getCommitDiff(f1, f2)).toContain('Z.ts')
  })
})

describe('known limits and call order', () => {
  it('a binary PR change absent from the Azure delta does not stop a skip', async () => {
    const base = lines('line', 20)
    const nul = String.fromCharCode(0)
    const m0 = sha(1), f1 = sha(2), m1 = sha(3), f2 = sha(4)
    const fake = new FakeAzure({ lastMergeSourceCommit: f2, lastMergeTargetCommit: m1 })
    fake.add(m0, [], { 'A.ts': base, 'img.bin': 'a' + nul, 'C.ts': base })
    fake.add(f1, [m0], { 'A.ts': base.replace('line 5', 'x'), 'img.bin': 'a' + nul, 'C.ts': base })
    fake.add(m1, [m0], { 'A.ts': base, 'img.bin': 'a' + nul, 'C.ts': lines('t', 9) })
    fake.add(f2, [f1, m1], { 'A.ts': base.replace('line 5', 'x'), 'img.bin': 'b' + nul, 'C.ts': lines('t', 9) })
    const a = adapterFor(fake)
    await a.getPullRequestInfo('7')
    const raw = await a.getCommitDiff(f1, f2)
    expect(raw).not.toContain('img.bin')
    const ctx: any = { adapter: a, prInfo: { targetCommit: m1, sourceCommit: f2 }, changedFiles: await a.getChangedFiles('7') }
    expect(await narrowTargetMergeDelta(ctx, f1, f2, raw)).toBeNull()
  })

  it('costs one commit lookup for the production order: delta fetch with the 12-character hash, then the check', async () => {
    const { fake, f1, f3, m1 } = targetMerged()
    const a = adapterFor(fake)
    await a.getPullRequestInfo('7')
    const raw = await a.getCommitDiff(f1.slice(0, 12), f3)
    const ctx: any = { adapter: a, prInfo: { targetCommit: m1, sourceCommit: f3 }, changedFiles: await a.getChangedFiles('7') }
    const out = await narrowTargetMergeDelta(ctx, f1.slice(0, 12), f3, raw)
    expect(out).not.toContain('C.ts')
    expect(fake.lookupCalls).toBe(1)
  })

  it('reads the live rename shape: old path from sourceServerItem, the vacated path as a delete', async () => {
    const base = lines('line', 20)
    const m0 = sha(1), f1 = sha(2)
    const fake = new FakeAzure({ lastMergeSourceCommit: f1, lastMergeTargetCommit: m0 })
    fake.add(m0, [], { 'A.ts': base })
    fake.add(f1, [m0], { 'A2.ts': base.replace('line 3', 'x') })
    fake.commits[f1].renamed = { 'A2.ts': 'A.ts' }
    const a = adapterFor(fake)
    const entries = (await fake.get('/diffs/commits', { params: { baseVersion: m0, targetVersion: f1, diffCommonCommit: true } })).data.changes
    const renamed = entries.find((c: any) => c.changeType === 'edit, rename')
    expect(renamed.sourceServerItem).toBe('/A.ts')
    expect(renamed.item.originalPath).toBeUndefined()
    const diff = await a.getPrDiffAt(f1, m0)
    expect(diff).toContain('rename from A.ts\nrename to A2.ts')
    expect(diff).toMatch(/diff --git a\/A\.ts b\/A\.ts\nindex [0-9a-f]{40}\.\.0{40}/)
  })
})

describe('azureTargetMergeCheck default', () => {
  it('is on for Azure cloud hosts when unset', () => {
    expect(azureTargetMergeCheck('https://dev.azure.com', undefined)).toBe(true)
    expect(azureTargetMergeCheck('https://acme.visualstudio.com', undefined)).toBe(true)
  })
  it('is off for any other base URL when unset', () => {
    expect(azureTargetMergeCheck('https://tfs.corp.example/tfs', undefined)).toBe(false)
    expect(azureTargetMergeCheck('https://evil-dev.azure.com.example', undefined)).toBe(false)
    expect(azureTargetMergeCheck('not a url', undefined)).toBe(false)
  })
  it('treats an empty value as unset', () => {
    expect(azureTargetMergeCheck('https://dev.azure.com', '')).toBe(true)
    expect(azureTargetMergeCheck('https://tfs.corp.example/tfs', '')).toBe(false)
  })
  it('uses an explicit value as given on any host', () => {
    expect(azureTargetMergeCheck('https://tfs.corp.example/tfs', 'true')).toBe(true)
    expect(azureTargetMergeCheck('https://dev.azure.com', 'false')).toBe(false)
  })
})

describe('ancestorCommit', () => {
  it('only since-found calls carry a request timeout', async () => {
    const { fake, f1, f2 } = targetMerged()
    const a = adapterFor(fake)
    await a.getFileContentOptional('A.ts', f1)
    await a.ancestorCommit(f1.slice(0, 12), f2)
    await a.getFileContent('A.ts', f1)
    const timeouts = clientMock.get.mock.calls.map(c => c[1]?.timeout)
    expect(timeouts).toEqual([30000, 30000, undefined])
  })

  it('since-found file reads use the bounded client and leave the required one alone', async () => {
    const { fake, f1 } = targetMerged()
    const a = adapterFor(fake)
    const required = { get: vi.fn() }
    ;(a as unknown as { client: unknown }).client = required
    expect(await a.getFileContentOptional('A.ts', f1)).toBe(await fake.get('/_apis/git/repositories/repo/items', { params: { path: '/A.ts', 'versionDescriptor.version': f1 } }).then(r => r.data))
    expect(required.get).not.toHaveBeenCalled()
  })

  it('returns the full id of a commit reachable from head and null for one that is not, without the iterations fallback', async () => {
    const { fake, f1, f2 } = targetMerged()
    const a = adapterFor(fake)
    expect(await a.ancestorCommit(f1.slice(0, 12), f2)).toBe(f1)
    expect(await a.ancestorCommit('0'.repeat(12), f2)).toBeNull()
    expect(fake.rest.some(r => r.includes('/iterations'))).toBe(false)
    expect(fake.lookupCalls).toBe(2)
  })

  it('throws when the prefix matches several commits or the lookup fails', async () => {
    const x = sha(11)
    const y = x.slice(0, 12) + sha(12).slice(12)
    const fake = new FakeAzure({ lastMergeSourceCommit: x, lastMergeTargetCommit: sha(1) })
    fake.add(sha(1), [], { 'A.ts': lines('line', 10) })
    fake.add(y, [sha(1)], { 'A.ts': lines('other', 10) })
    fake.add(x, [y], { 'A.ts': lines('line', 10) })
    const a = adapterFor(fake)
    await expect(a.ancestorCommit(x.slice(0, 12), x)).rejects.toThrow(/matches 2 commits/)
    fake.failCommitsLookup = true
    await expect(a.ancestorCommit(y.slice(0, 12), x)).rejects.toBeTruthy()
  })
})
