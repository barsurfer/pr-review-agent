// In-memory Azure DevOps git API shaped like the live playground captures (RESULTS.md): blob ids, sourceServerItem renames, allChangesIncluded only on the last page.
import { createHash } from 'node:crypto'

export interface FakeCommit { files: Record<string, string>; parents: string[]; renamed?: Record<string, string> }

// Distinct leading characters per id, like real SHAs; padded ids would hide any 12-character truncation bug.
export const sha = (n: number): string => createHash('sha1').update('commit' + n).digest('hex')

const blobId = (content: string): string => createHash('sha1').update('blob ' + content).digest('hex')

export interface FakeComment { id: number; parentCommentId: number; content: string; author: { id: string; displayName: string }; commentType: 'text' | 'system'; isDeleted?: boolean; publishedDate: string }
export interface FakeThread { id: number; status?: string; isDeleted?: boolean; threadContext?: unknown; properties?: Record<string, unknown>; comments: FakeComment[] }

export const httpError = (status?: number): Error => Object.assign(new Error(status ? `HTTP ${status}` : 'socket hang up'), { isAxiosError: true, ...(status ? { response: { status } } : { code: 'ECONNRESET' }) })

export const BOT_ID = '9f2c41d0-0000-4000-8000-000000000000'
export const HUMAN_ID = '3a1b77c2-1111-4111-8111-000000000001'

export class FakeAzure {
  commits: Record<string, FakeCommit> = {}
  diffCalls: Array<{ baseVersion: string; targetVersion: string; diffCommonCommit: boolean }> = []
  itemCalls: Array<{ path: string; version: string }> = []
  omitCommonCommit = false
  omitBlobIds = false
  withFolders = false
  pageSize = 0
  ignoreSkip = false
  failItemAt: string | null = null
  failDiffAt: number | null = null
  failCommitsLookup = false
  commitCalls: string[] = []
  lookupCalls = 0
  threads: FakeThread[] = []
  rest: string[] = []
  writes: Array<{ method: 'POST' | 'PATCH'; url: string; data: any }> = []
  bot = { id: BOT_ID, displayName: 'Review Bot' }
  connectionName: string | undefined
  connectionStatus = 200
  failWrite?: (n: number, method: string, url: string) => Error | undefined
  lateCommit = false
  afterWrite?: (n: number) => void
  onGet?: (url: string) => void
  private writeCount = 0
  private nextThread = 1
  private clock = 0

  constructor(public pr: { lastMergeSourceCommit: string; lastMergeTargetCommit: string }) {}

  private stamp(): string {
    return new Date(Date.UTC(2026, 0, 1, 0, 0, ++this.clock)).toISOString()
  }

  private threadAt(id: number): FakeThread {
    const t = this.threads.find(x => x.id === id)
    if (!t) throw httpError(404)
    return t
  }

  // Ids restart at 1 in every thread, like live Azure; a deleted comment keeps its number.
  addComment(threadId: number, content: string, o: { parent?: number; author?: { id: string; displayName: string }; type?: 'text' | 'system'; deleted?: boolean } = {}): FakeComment {
    const t = this.threadAt(threadId)
    const id = t.comments.reduce((m, c) => Math.max(m, c.id), 0) + 1
    const c: FakeComment = {
      id, parentCommentId: o.parent ?? (t.comments.length === 0 ? 0 : 1), content, author: o.author ?? { id: HUMAN_ID, displayName: 'Jane Doe' },
      commentType: o.type ?? 'text', publishedDate: this.stamp(), ...(o.deleted ? { isDeleted: true } : {}),
    }
    t.comments.push(c)
    return c
  }

  addThread(content: string, o: { author?: { id: string; displayName: string }; context?: unknown; deleted?: boolean; properties?: Record<string, unknown>; type?: 'text' | 'system' } = {}): FakeThread {
    const t: FakeThread = { id: this.nextThread++, status: 'active', comments: [], ...(o.context ? { threadContext: o.context } : {}), ...(o.deleted ? { isDeleted: true } : {}), ...(o.properties ? { properties: o.properties } : {}) }
    this.threads.push(t)
    this.addComment(t.id, content, { parent: 0, author: o.author, type: o.type })
    return t
  }

  // What live Azure leaves when a human deletes the summary: the thread stays, its root comment is a tombstone.
  deleteRoot(thread: FakeThread): void {
    thread.comments[0].isDeleted = true
  }

  private record(method: 'POST' | 'PATCH', url: string, data: any): Error | undefined {
    this.writeCount++
    this.rest.push(`${method} ${url}`)
    this.writes.push({ method, url, data: JSON.parse(JSON.stringify(data)) })
    return this.failWrite?.(this.writeCount, method, url)
  }

  post = async (url: string, data: any): Promise<{ data: any }> => {
    const err = this.record('POST', url, data)
    const m = /\/pullRequests\/\d+\/threads(?:\/(\d+)\/comments)?$/.exec(url)
    if (!m) return Promise.reject(new Error('unexpected url ' + url))
    const apply = (): any => {
      if (m[1]) return JSON.parse(JSON.stringify(this.addComment(Number(m[1]), data.content, { parent: data.parentCommentId, author: this.bot })))
      const t = this.addThread(data.comments[0].content, { author: this.bot, properties: data.properties, type: data.comments[0].commentType === 3 ? 'system' : 'text' })
      if (data.status === undefined) delete t.status
      else t.status = data.status === 1 ? 'active' : String(data.status)
      return JSON.parse(JSON.stringify(t))
    }
    if (err) {
      if (this.lateCommit) apply()
      return Promise.reject(err)
    }
    const out = apply()
    this.afterWrite?.(this.writeCount)
    return { data: out }
  }

  patch = async (url: string, data: any): Promise<{ data: any }> => {
    const err = this.record('PATCH', url, data)
    const ts = /\/pullRequests\/\d+\/threads\/(\d+)$/.exec(url)
    if (ts) {
      if (err) return Promise.reject(err)
      const t = this.threadAt(Number(ts[1]))
      if (data.status === 0) delete t.status
      else t.status = String(data.status)
      return { data: JSON.parse(JSON.stringify(t)) }
    }
    const m = /\/pullRequests\/\d+\/threads\/(\d+)\/comments\/(\d+)$/.exec(url)
    if (!m) return Promise.reject(new Error('unexpected url ' + url))
    if (err) return Promise.reject(err)
    const c = this.threads.find(t => t.id === Number(m[1]))?.comments.find(x => x.id === Number(m[2]))
    if (!c || c.isDeleted) return Promise.reject(httpError(404))
    c.content = data.content
    this.afterWrite?.(this.writeCount)
    return { data: JSON.parse(JSON.stringify(c)) }
  }

  add(id: string, parents: string[], files: Record<string, string>): string {
    this.commits[id] = { parents, files }
    return id
  }

  ancestors(id: string): string[] {
    const seen: string[] = []
    const walk = (c: string): void => { if (!seen.includes(c)) { seen.push(c); this.commits[c].parents.forEach(walk) } }
    walk(id)
    return seen
  }

  mergeBase(a: string, b: string): string {
    const inB = new Set(this.ancestors(b))
    const shared = this.ancestors(a).filter(c => inB.has(c))
    return shared.sort((x, y) => this.ancestors(y).length - this.ancestors(x).length)[0]
  }

  private changes(from: string, to: string): any[] {
    const a = this.commits[from].files
    const b = this.commits[to].files
    const renamed = this.commits[to].renamed ?? {}
    const oldNames = new Set(Object.entries(renamed).filter(([n, o]) => !(n in a) && o in a).map(([, o]) => o))
    const ids = (oldContent: string | undefined, newContent: string | undefined) => this.omitBlobIds ? {} : {
      ...(oldContent !== undefined ? { originalObjectId: blobId(oldContent) } : {}),
      ...(newContent !== undefined ? { objectId: blobId(newContent) } : {}),
    }
    const out: any[] = []
    for (const p of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (a[p] === b[p]) continue
      if (renamed[p] !== undefined && !(p in a) && renamed[p] in a) {
        const old = renamed[p]
        out.push({ item: { path: '/' + p, gitObjectType: 'blob', ...ids(a[old], b[p]) }, changeType: 'edit, rename', sourceServerItem: '/' + old })
        continue
      }
      if (oldNames.has(p) && !(p in b)) {
        out.push({ item: { path: '/' + p, gitObjectType: 'blob', ...ids(a[p], undefined), ...(this.omitBlobIds ? {} : { objectId: '' }) }, changeType: 'delete, sourceRename' })
        continue
      }
      out.push({
        item: { path: '/' + p, gitObjectType: 'blob', ...ids(a[p], b[p]), ...(p in b || this.omitBlobIds ? {} : { objectId: '' }) },
        changeType: !(p in a) ? 'add' : !(p in b) ? 'delete' : 'edit',
      })
    }
    if (this.withFolders) out.unshift({ item: { path: '/src', isFolder: true, gitObjectType: 'tree' }, changeType: 'edit' })
    return out
  }

  get = async (url: string, cfg: { params?: Record<string, any> } = {}): Promise<{ data: any }> => {
    const p = cfg.params ?? {}
    this.onGet?.(url)
    this.rest.push(`GET ${url.replace(/^.*\/_apis\//, '/_apis/')}${url.includes('/items') ? ` ${p.path}@${String(p['versionDescriptor.version']).slice(0, 12)}` : url.includes('/diffs/commits') ? ` ${String(p.baseVersion).slice(0, 12)}..${String(p.targetVersion).slice(0, 12)}` : ''}`)
    if (url.includes('/_apis/connectionData')) {
      if (p['api-version'] === '7.1' || this.connectionStatus !== 200) return Promise.reject(httpError(this.connectionStatus === 200 ? 400 : this.connectionStatus))
      return { data: { authenticatedUser: { id: this.bot.id, providerDisplayName: this.connectionName ?? this.bot.displayName } } }
    }
    if (/\/pullRequests\/\d+\/threads$/.test(url)) return { data: { value: JSON.parse(JSON.stringify(this.threads)) } }
    if (url.includes('/diffs/commits')) {
      const baseVersion = p.baseVersion as string
      const targetVersion = p.targetVersion as string
      const diffCommonCommit = p.diffCommonCommit === true
      if (!/^[0-9a-f]{40}$/.test(baseVersion) || !/^[0-9a-f]{40}$/.test(targetVersion)) {
        return Promise.reject({ isAxiosError: true, response: { status: 400 } })
      }
      this.diffCalls.push({ baseVersion, targetVersion, diffCommonCommit })
      if (this.failDiffAt !== null && this.diffCalls.length >= this.failDiffAt) return Promise.reject({ isAxiosError: true, response: { status: 429 } })
      const common = this.mergeBase(baseVersion, targetVersion)
      const all = this.changes(diffCommonCommit ? common : baseVersion, targetVersion)
      const skip = this.ignoreSkip ? 0 : Number(p.$skip ?? 0)
      const page = this.pageSize ? all.slice(skip, skip + this.pageSize) : all
      const data: any = {
        baseCommit: baseVersion,
        targetCommit: targetVersion,
        changes: page,
      }
      // Live Azure drops the false boolean: only the final page carries allChangesIncluded.
      if (!this.pageSize || skip + page.length >= all.length) data.allChangesIncluded = true
      if (!this.omitCommonCommit && skip === 0) data.commonCommit = common
      return { data }
    }
    if (url.includes('/items')) {
      const version = p['versionDescriptor.version'] as string
      const path = String(p.path).replace(/^\//, '')
      this.itemCalls.push({ path, version })
      const content = this.commits[version]?.files[path]
      if (content === undefined || version === this.failItemAt) return Promise.reject({ isAxiosError: true, response: { status: 404 } })
      return { data: content }
    }
    const one = /\/commits\/([0-9a-f]{40})$/.exec(url)
    if (one) {
      this.commitCalls.push(one[1])
      return { data: { commitId: one[1], parents: this.commits[one[1]].parents } }
    }
    if (url.endsWith('/commits')) {
      this.lookupCalls++
      if (this.failCommitsLookup) return Promise.reject({ isAxiosError: true, response: { status: 500 } })
      return { data: { value: this.ancestors(p['searchCriteria.itemVersion.version']).map(commitId => ({ commitId })) } }
    }
    if (/\/pullRequests\/\d+$/.test(url)) {
      return {
        data: {
          pullRequestId: 7, title: 't', createdBy: { displayName: 'd' },
          sourceRefName: 'refs/heads/feature', targetRefName: 'refs/heads/main',
          lastMergeSourceCommit: { commitId: this.pr.lastMergeSourceCommit },
          lastMergeTargetCommit: { commitId: this.pr.lastMergeTargetCommit },
        },
      }
    }
    return Promise.reject(new Error('unexpected url ' + url))
  }
}

const lines = (tag: string, n: number): string => Array.from({ length: n }, (_, i) => `${tag} ${i}`).join('\n') + '\n'

// S1: the target moved on both files after the feature branched and only touched A.
export function movedTarget(): { fake: FakeAzure; m0: string; m1: string; f1: string } {
  const base = lines('line', 40)
  const m0 = sha(1), f1 = sha(2), m1 = sha(3)
  const fake = new FakeAzure({ lastMergeSourceCommit: f1, lastMergeTargetCommit: m1 })
  fake.add(m0, [], { 'A.ts': base, 'B.ts': base })
  fake.add(f1, [m0], { 'A.ts': base.replace('line 5', 'line 5 changed'), 'B.ts': base })
  fake.add(m1, [m0], { 'A.ts': lines('main-a', 60), 'B.ts': lines('main-b', 60) })
  return { fake, m0, m1, f1 }
}

// S2: after review at f1 the author merges the target (which changed C.ts only) and adds a small commit.
export function targetMerged(): { fake: FakeAzure; m1: string; f1: string; f2: string; f3: string } {
  const base = lines('line', 40)
  const m0 = sha(1), f1 = sha(2), m1 = sha(3), f2 = sha(4), f3 = sha(5)
  const fake = new FakeAzure({ lastMergeSourceCommit: f3, lastMergeTargetCommit: m1 })
  const fA = base.replace('line 5', 'line 5 changed')
  fake.add(m0, [], { 'A.ts': base, 'C.ts': base })
  fake.add(f1, [m0], { 'A.ts': fA, 'C.ts': base })
  fake.add(m1, [m0], { 'A.ts': base, 'C.ts': lines('main-c', 50) })
  fake.add(f2, [f1, m1], { 'A.ts': fA, 'C.ts': lines('main-c', 50) })
  fake.add(f3, [f2], { 'A.ts': fA.replace('line 30', 'line 30 changed'), 'C.ts': lines('main-c', 50) })
  return { fake, m1, f1, f2, f3 }
}

// Target edits a PR file far from the PR's hunk, so the text of the PR's own diff is the same before and after the merge.
export function targetEditsPrFile(): { fake: FakeAzure; m1: string; f1: string; f2: string } {
  const base = lines('line', 40)
  const m0 = sha(1), f1 = sha(2), m1 = sha(3), f2 = sha(4)
  const fake = new FakeAzure({ lastMergeSourceCommit: f2, lastMergeTargetCommit: m1 })
  const fA = base.replace('line 5', 'line 5 changed')
  const tA = base.replace('line 35', 'line 35 by target')
  fake.add(m0, [], { 'A.ts': base, 'D.ts': base })
  fake.add(f1, [m0], { 'A.ts': fA, 'D.ts': base })
  fake.add(m1, [m0], { 'A.ts': tA, 'D.ts': lines('main-d', 50) })
  fake.add(f2, [f1, m1], { 'A.ts': fA.replace('line 35', 'line 35 by target'), 'D.ts': lines('main-d', 50) })
  return { fake, m1, f1, f2 }
}
