import { describe, it, expect, vi } from 'vitest'
import { matches, type MappedEntry } from '../match.js'
import { planRun } from '../plan.js'
import { rootBody } from '../compose.js'
import { canonTitle, TITLELESS } from '../../render/finding-renderer.js'
import { buildRegistry } from '../registry.js'
import { resolveIdentity, type IdentityResult } from '../identity.js'
import { writeInline, type WriteInput, type WriterAdapter } from '../writer.js'
import type { ThreadEntry } from '../types.js'

const entry = (o: Partial<ThreadEntry> = {}): ThreadEntry => ({
  id: 'F1', k: 1, severity: 'HIGH', title: TITLELESS, gist: '', file: 'src/a.ts', lines: '1',
  openedAt: 'a'.repeat(12), rootId: '1', url: 'u', resolved: false, humanComments: 0, block: true, ...o,
})
const mapped = (e: ThreadEntry, line = 1): MappedEntry => ({ entry: e, loc: { file: e.file, line, g: 0, mapped: true } })

describe('titleless block roots', () => {
  it('match by location, so two unrelated findings far apart stay distinct', () => {
    const m = mapped(entry())
    expect(matches(m, { title: '', file: 'src/a.ts', lines: '999' }, 'open')).toBe(false)
    expect(matches(m, { title: 'Anything', file: 'src/a.ts', lines: '999' }, 'open')).toBe(false)
    expect(matches(m, { title: 'Anything', file: 'src/a.ts', lines: '2' }, 'open')).toBe(true)
  })
  it('a titled block root keeps matching on the title', () => {
    expect(matches(mapped(entry({ title: 'Pool leaks' })), { title: 'Pool leaks', file: 'src/a.ts', lines: '999' }, 'open')).toBe(true)
  })
})

describe('same-run twins', () => {
  const DIFF = 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -8,3 +8,4 @@\n c8\n c9\n+added10\n c11\n'
  const long = 'Buffer · ' + 'a'.repeat(120)
  const find = (title: string) => ({ severity: 'HIGH' as const, title, body: 'b', file: 'src/a.ts', lines: '10' })

  it('plans one root when the second finding is the first one in canonical spelling', () => {
    const plan = planRun({ findings: [find(long), find(canonTitle(long))], entries: [], diff: DIFF, nextK: 1, lowThreads: false })
    expect(plan.create.map(r => r.id)).toEqual(['F1'])
    expect(plan.suppressed.sameRun).toHaveLength(1)
  })
})

describe('null thread body', () => {
  it('renders as an empty body', () => {
    const text = rootBody({ severity: 'HIGH', title: 't', body: null as never, id: 'F1', c12: 'a'.repeat(12), file: 'src/a.ts', lines: '1' })
    expect(text).toContain('#### F1 · HIGH – t\n`src/a.ts:1`')
  })
})

describe('root rendering failures', () => {
  const identity = resolveIdentity({ ids: ['me'], names: ['bot'] }, '') as Extract<IdentityResult, { status: 'api' }>
  it('a local throw never reaches the POST, fails only that root and is not reported as uncertain', async () => {
    const post = vi.fn()
    const adapter = {
      getPullRequestInfo: async () => ({ sourceCommit: 'a'.repeat(40) }),
      listMarkedThreads: async () => [],
      postInlineComment: post, postTopLevelComment: vi.fn(), postThreadComment: vi.fn(), editComment: vi.fn(),
    } as unknown as WriterAdapter
    const reg = buildRegistry([], identity)
    if (reg.status !== 'ok') throw new Error('load failed')
    const input = {
      adapter, prId: '7', head: 'a'.repeat(40), identity, dryRun: false, forced: false, mode: 'review', summary: reg.summary, nextN: 1, entries: reg.entries,
      roots: [{ id: 'F1', finding: { severity: 'HIGH', title: 't', body: 'b' }, path: 'src/a.ts', line: 1 }],
      rootText: () => { throw new Error('render broke') }, answers: [], notes: [], markHeadChecked: () => {},
    } as unknown as WriteInput
    const res = await writeInline(input)
    expect(post).not.toHaveBeenCalled()
    expect(res.failed).toEqual([expect.objectContaining({ reason: 'post_failed' })])
    expect(res.posted).toEqual([])
  })
})

describe('fix part with a null body', () => {
  it('does not throw and uses an empty body', async () => {
    const { fixPart } = await import('../compose.js')
    const p = fixPart({ body: null as never, proposal: 'x = 1' })
    expect(p?.body).toBe('')
    expect(p?.code).toContain('x = 1')
  })
})
