// ---------------------------------------------------------------------------
// Azure DevOps VCS adapter — WORK IN PROGRESS / EXPERIMENTAL.
//
// Implements the full VCSAdapter interface against the Azure DevOps REST API
// v7.1 (cloud Services and on-prem Server share the API; only the base URL
// differs). Validated end-to-end against a live cloud Services org (PR info, diff
// reconstruction, context fetch, posting, footer dedup, delta re-review, and the
// comment-triggered reply flow); still WIP for on-prem Server.
//
// The crux is diff reconstruction: Azure has no native unified-diff endpoint, so
// getDiff/getCommitDiff rebuild a git-style unified diff from the `diffs/commits`
// change list plus old/new blob content, byte-compatible with what filterDiff /
// countChangedLines / scanTodos already parse.
// ---------------------------------------------------------------------------

import axios, { AxiosInstance } from 'axios'
import { buildUnifiedFilePatch, type BlobIds } from './unified-patch.js'
import { hasReviewFooter, hasReplyFooter } from '../review/formatter.js'
import type { VCSAdapter, CompactCapableAdapter, PRInfo, ChangedFile, ReviewComment, CommentReply, ReplyResult, MarkedThread, MarkedComment, PostedComment, AgentIdentity, SummaryFooter, ProbeRoot, ReviewEvent, ReviewEventResult } from './adapter.js'
import { AGENT_REPLY_AUTHOR, authorIdOf, PrTooLargeError, ReviewEventLookupError } from './adapter.js'
import { AZURE_MARKUP, type Markup } from '../render/markup.js'
import { createVcsClients, withCallLog } from './http-retry.js'
import { AZURE_EVENT_KEYS, azureEventText, parseEventText, sameEvent } from './review-event.js'

// Skip content-diffing files past this size — huge blobs blow up the diff and the
// size thresholds without adding review value (mirrors the context-fetch caps).
const MAX_DIFF_FILE_CHARS = 400_000

// The Azure client has no timeout of its own, so the optional since-found reads carry one.
const SINCE_FOUND_TIMEOUT_MS = 30_000

const DIFF_PAGE_SIZE = 1000

// Hitting the cap means the server ignores $skip; throwing fails open to the full review instead of a silently truncated change list.
const MAX_DIFF_PAGES = 50

class DiffPageCapError extends Error {}

// Azure refuses comments past 500 per thread, counting deleted and system ones; fetchThreads filters tombstones, so the raw size is kept aside.
const COMMENT_CAP = 500
const rawSize = new WeakMap<object, { count: number; max: number }>()

const GUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const MENTION_MARKDOWN = new RegExp(String.raw`@<\s*(${GUID})\s*>`, 'gi')
const MENTION_HTML = new RegExp(String.raw`data-vss-mention=["']version:\d+(?:\.\d+)?,(${GUID})["']`, 'gi')

const isTextComment = (c: any): boolean => c.commentType === undefined || c.commentType === 'text' || c.commentType === 1
const lowerId = (id: unknown): string[] => (typeof id === 'string' && id ? [id.toLowerCase()] : [])

const THREAD_TYPE = 'CodeReviewThreadType'
const strProp = (v: string) => ({ $type: 'System.String', $value: v })
const prop = (t: any, name: string): string | undefined => {
  const v = t?.properties?.[name]
  const raw = v !== null && typeof v === 'object' ? v.$value : v
  return raw === undefined || raw === null ? undefined : String(raw)
}

type AzureChangeType = 'add' | 'edit' | 'delete' | 'rename'

interface AzureChange {
  path: string
  originalPath?: string
  changeType: AzureChangeType
  objectId?: string
  originalObjectId?: string
}

interface AzureCommitDiff {
  baseCommit: string
  commonCommit?: string
  targetCommit: string
  changes: AzureChange[]
}

function isEventThread(t: any): boolean {
  if (prop(t, AZURE_EVENT_KEYS.summary) !== undefined || prop(t, AZURE_EVENT_KEYS.number) !== undefined) return true
  if (prop(t, THREAD_TYPE) !== 'AutoCompleteUpdate') return false
  const root = (t.comments ?? []).find((c: any) => c.parentCommentId === 0)
  return !!root && !isTextComment(root) && parseEventText(root.content ?? '') !== null
}

export class AzureDevOpsAdapter implements VCSAdapter, CompactCapableAdapter {
  readonly summaryFooter: SummaryFooter = { history: 'details', state: 'hidden' }
  readonly markup: Markup = AZURE_MARKUP
  private readonly client: AxiosInstance
  private readonly optionalClient: AxiosInstance
  private readonly foundFileClient: AxiosInstance
  private readonly mergeCheckClient: AxiosInstance
  private readonly sinceFoundClient: AxiosInstance
  private readonly identityClient: AxiosInstance
  private readonly authHeader: string
  private repoSlug = ''
  private prId = ''
  private prHead = ''
  private readonly resolved = new Map<string, string>()
  private readonly agentAuthors = new Map<string, string>()
  private readonly blockingRoots = new Map<string, string>()
  private readonly unblocked = new Set<string>()
  private readonly configuredAgentId: string

  // deltaIndex adds `index` lines to the delta diff only when the target-merge check needs them, so the reviewer's input is otherwise unchanged.
  constructor(private readonly baseUrl: string, private readonly org: string, private readonly project: string, pat: string, accessToken = '', private readonly deltaIndex = false, private readonly pageSize = DIFF_PAGE_SIZE, agentAccountId = '', lookupRetry = true) {
    this.configuredAgentId = agentAccountId.trim().toLowerCase()
    // Auth precedence: AZURE_ACCESS_TOKEN (OAuth Bearer — e.g. an Azure Pipelines
    // System.AccessToken, no PAT needed) wins over AZURE_PAT (HTTP Basic with an
    // empty username: base64(":{PAT}")). One of the two must be supplied.
    this.authHeader = accessToken
      ? `Bearer ${accessToken}`
      : 'Basic ' + Buffer.from(`:${pat}`).toString('base64')
    const base = axios.create({
      baseURL: `${baseUrl}/${encodeURIComponent(org)}/${encodeURIComponent(project)}/_apis/git`,
      headers: {
        Authorization: this.authHeader,
        'Content-Type': 'application/json',
      },
      params: { 'api-version': '7.1' },   // required on every Azure DevOps call
    })
    const clients = createVcsClients(base, 'azure', { lookupRetry })
    this.client = clients.required
    // The kill switch restores the old lookup, which never retried on Azure.
    this.optionalClient = lookupRetry ? clients.optional : withCallLog(base, 'azure')
    this.foundFileClient = lookupRetry ? clients.foundFile : this.optionalClient
    this.mergeCheckClient = clients.mergeCheck
    this.sinceFoundClient = clients.sinceFound
    this.identityClient = clients.identity
    console.warn('Azure DevOps adapter is experimental (WIP) — validated live on cloud Services (reviews + reply flow); on-prem Server is unverified.')
  }

  async getPullRequestInfo(prId: string): Promise<PRInfo> {
    const repo = this.getRepoSlug()
    const { data } = await this.client.get(`/repositories/${encodeURIComponent(repo)}/pullRequests/${prId}`)
    const sourceCommit: string | undefined = data.lastMergeSourceCommit?.commitId
    // An empty head would post a footer no later run can dedup against.
    if (!sourceCommit) throw new Error(`PR ${prId} has no lastMergeSourceCommit — cannot tell which head to review`)
    // getCommitDiff has no PR id but needs one to find a force-pushed-away commit in the PR's iterations.
    this.prId = prId
    this.prHead = sourceCommit
    return {
      id: String(data.pullRequestId),
      title: data.title,
      description: data.description ?? '',
      author: data.createdBy?.displayName ?? 'Unknown',
      sourceBranch: stripRefsHeads(data.sourceRefName),
      targetBranch: stripRefsHeads(data.targetRefName),
      sourceCommit,
      targetCommit: data.lastMergeTargetCommit?.commitId,
    }
  }

  async getDiff(prId: string): Promise<string> {
    const { base, target } = await this.getPrCommits(prId)
    // diffCommonCommit → three-dot (merge-base) diff, matching how a PR renders.
    try {
      return await this.buildDiff(base, target, true)
    } catch (err: unknown) {
      // A first review that cannot list every file must skip cleanly, never fail the build; the delta and check paths keep their own fail-open.
      if (err instanceof DiffPageCapError) throw new PrTooLargeError(prId, err.message)
      throw err
    }
  }

  async getCommitDiff(fromCommit: string, toCommit: string): Promise<string> {
    // Delta re-reviews pass the previous commit from the review footer, which is abbreviated.
    // Azure's diffs/commits rejects short SHAs, so resolve it to a full 40-char id first.
    const base = await this.resolveCommit(fromCommit, toCommit)
    // Two-dot diff: exactly the changes introduced between the two commits.
    // Strict: a delta that silently drops a listed file could let the run mark the head as checked.
    return this.buildDiff(base, toCommit, false, true, this.deltaIndex)
  }

  // Blob ids only, no file content: the target-merge check compares `index` lines, so one diffs/commits call per pinned diff is enough.
  async getPrDiffAt(sourceCommit: string, targetCommit: string): Promise<string> {
    const src = await this.resolveCommit(sourceCommit, this.prHead, this.mergeCheckClient)
    const { changes } = await this.fetchCommitDiff(targetCommit, src, true, this.mergeCheckClient)
    return changes.map(blobOnlySection).join('')
  }

  async getCommitParents(commit: string): Promise<string[]> {
    const repo = this.getRepoSlug()
    const { data } = await this.mergeCheckClient.get(`/repositories/${encodeURIComponent(repo)}/commits/${commit}`)
    return (data.parents ?? []).filter((p: unknown): p is string => typeof p === 'string')
  }

  async getChangedFiles(prId: string): Promise<ChangedFile[]> {
    const { base, target } = await this.getPrCommits(prId)
    const { changes } = await this.fetchCommitDiff(base, target, true)
    return changes.map(c => ({ path: c.path, status: mapStatus(c.changeType) }))
  }

  async getFileContent(filePath: string, ref: string): Promise<string> {
    return this.readFile(this.client, filePath, ref)
  }

  async getFileContentOptional(filePath: string, ref: string): Promise<string> {
    return this.readFile(this.sinceFoundClient, filePath, ref, SINCE_FOUND_TIMEOUT_MS)
  }

  private async readFile(client: AxiosInstance, filePath: string, ref: string, timeout?: number): Promise<string> {
    const repo = this.getRepoSlug()
    const { data } = await client.get(`/repositories/${encodeURIComponent(repo)}/items`, {
      params: {
        path: withLeadingSlash(filePath),
        'versionDescriptor.version': ref,
        'versionDescriptor.versionType': 'commit',
      },
      headers: { Accept: 'text/plain' },
      responseType: 'text',
      ...(timeout ? { timeout } : {}),
    })
    return data as string
  }

  async getRepoFileContent(filePath: string, ref = 'HEAD', opts?: { found?: boolean }): Promise<string | null> {
    const repo = this.getRepoSlug()
    const params: Record<string, string> = { path: withLeadingSlash(filePath) }
    // 'HEAD' is not an Azure version type — omit the descriptor to hit the default branch tip.
    // Otherwise pick the version type by ref shape: a hex SHA is a commit, anything else
    // (e.g. a branch name like "main") must be queried as a branch or Azure returns 400.
    if (ref && ref !== 'HEAD') {
      params['versionDescriptor.version'] = ref
      params['versionDescriptor.versionType'] = /^[0-9a-f]{7,40}$/i.test(ref) ? 'commit' : 'branch'
    }
    try {
      const { data } = await (opts?.found ? this.foundFileClient : this.optionalClient).get(`/repositories/${encodeURIComponent(repo)}/items`, {
        params,
        headers: { Accept: 'text/plain' },
        responseType: 'text',
      })
      return data as string
    } catch (err: unknown) {
      // Missing file (404) or an unresolvable ref (400) → no repo prompt here; caller defaults.
      const status = axios.isAxiosError(err) ? err.response?.status : undefined
      if (status === 404 || status === 400) return null
      throw err
    }
  }

  async postComment(prId: string, body: string): Promise<{ url: string } | void> {
    const repo = this.getRepoSlug()
    // No thread status: only active/pending threads block the comment-resolution policy, and the review must never gate a merge.
    const res = await this.client.post(`/repositories/${encodeURIComponent(repo)}/pullRequests/${prId}/threads`, {
      comments: [{ parentCommentId: 0, content: body, commentType: 1 }],
    })
    const id = res?.data?.id
    if (id !== undefined && id !== null) return { url: this.threadUrl(prId, id) }
  }

  async getPreviousReviewComments(prId: string, probe?: (root: ProbeRoot) => void): Promise<ReviewComment[]> {
    const comments: ReviewComment[] = []
    for (const thread of await this.fetchThreads(prId)) {
      const root = probe && !thread.isDeleted ? (thread.comments ?? []).filter(isTextComment).find((c: any) => c.parentCommentId === 0) : undefined
      if (root) {
        const path = thread.threadContext?.filePath
        probe!({
          id: `${thread.id}:${root.id}`, seq: Number(thread.id), body: root.content ?? '', author: root.author?.displayName ?? 'Unknown', authorIds: lowerId(root.author?.id), createdOn: root.publishedDate ?? '',
          ...(typeof path === 'string' ? { inline: { path: stripLeadingSlash(path) } } : {}),
        })
      }
      for (const c of thread.comments ?? []) {
        const body: string = c.content ?? ''
        // Match the agent's exact footer line, not a substring (see bitbucket.ts).
        if (hasReviewFooter(body)) {
          comments.push({ id: `${thread.id}:${c.id}`, body, createdOn: c.publishedDate })
        }
      }
    }
    return comments
  }

  async getRepliesToReviewComments(prId: string, reviewCommentIds: string[], includeAnswered = false): Promise<ReplyResult> {
    const reviewIds = new Set(reviewCommentIds)
    // Replies live in the SAME thread as the review comment they answer.
    const threadIds = new Set(reviewCommentIds.map(id => id.split(':')[0]))
    const humanReplies: CommentReply[] = []
    let agentReplyCount = 0
    let latestAgentReply = ''

    for (const thread of await this.fetchThreads(prId)) {
      const tid = String(thread.id)
      if (!threadIds.has(tid)) continue
      const parentReviewId = reviewCommentIds.find(id => id.split(':')[0] === tid)!
      for (const c of thread.comments ?? []) {
        const compositeId = `${tid}:${c.id}`
        const isReview = reviewIds.has(compositeId)
        const body: string = c.content ?? ''
        const createdOn: string = c.publishedDate
        // A reply footer is quotable by anyone, so only the review comments say who the agent is.
        if (isReview) this.noteAgentAuthor(c.author)
        if (isReview) continue   // the review comment itself, not a reply
        if (hasReplyFooter(body)) {
          agentReplyCount++
          if (createdOn > latestAgentReply) latestAgentReply = createdOn
          if (includeAnswered) {
            humanReplies.push({ id: compositeId, parentId: parentReviewId, author: AGENT_REPLY_AUTHOR, body, createdOn })
          }
          continue
        }
        humanReplies.push({ id: compositeId, parentId: parentReviewId, author: c.author?.displayName ?? 'Unknown', ...authorIdOf(c.author?.id), body, createdOn })
      }
    }

    if (includeAnswered) return { replies: humanReplies, agentReplyCount }
    if (!latestAgentReply) return { replies: humanReplies, agentReplyCount }
    return { replies: humanReplies.filter(r => r.createdOn > latestAgentReply), agentReplyCount }
  }

  async postReply(prId: string, parentId: string, body: string): Promise<{ url: string } | void> {
    const repo = this.getRepoSlug()
    const [threadId, commentId] = parentId.split(':')
    await this.client.post(
      `/repositories/${encodeURIComponent(repo)}/pullRequests/${prId}/threads/${threadId}/comments`,
      { content: body, parentCommentId: Number(commentId), commentType: 1 }
    )
    if (threadId) return { url: this.threadUrl(prId, threadId) }
  }

  async getAgentIdentity(): Promise<AgentIdentity> {
    try {
      // connectionData answers 400 to the instance's api-version 7.1, so the preview version is set per call.
      const { data } = await this.identityClient.get(`${this.baseUrl}/${encodeURIComponent(this.org)}/_apis/connectionData`, { params: { 'api-version': '7.1-preview' } })
      const user = data?.authenticatedUser
      return { ids: lowerId(user?.id), names: typeof user?.providerDisplayName === 'string' && user.providerDisplayName ? [user.providerDisplayName.toLowerCase()] : [] }
    } catch (err: unknown) {
      // Same contract as Bitbucket: an empty identity makes the engine fall back to AGENT_ACCOUNT_ID or stop, but the cause would otherwise be invisible.
      console.warn(`  connectionData lookup failed (${(err as Error)?.message})`)
      return { ids: [], names: [] }
    }
  }

  async listMarkedThreads(prId: string, isMarked: (body: string) => boolean): Promise<MarkedThread[]> {
    const out: MarkedThread[] = []
    for (const t of await this.fetchThreads(prId)) {
      if (t.isDeleted) continue
      const live: any[] = (t.comments ?? []).filter(isTextComment)
      const root = live.find(c => c.parentCommentId === 0)
      if (!root || !isMarked(root.content ?? '')) continue
      const rootId = `${t.id}:${root.id}`
      // Only the general summary thread is unblocked; a file-anchored root is a threads-view finding.
      if (blocksCompletion(t.status) && typeof t.threadContext?.filePath !== 'string') this.blockingRoots.set(rootId, String(t.id))
      else this.blockingRoots.delete(rootId)
      const liveIds = new Set(live.map(c => c.id))
      const mark = (c: any, id: string, seq: number, parentId?: string): MarkedComment => ({
        id, seq, ...(parentId ? { parentId } : {}), body: c.content ?? '', author: c.author?.displayName ?? 'Unknown', authorIds: lowerId(c.author?.id), createdOn: c.publishedDate ?? '',
      })
      const size = rawSize.get(t)
      const path = t.threadContext?.filePath
      const line = t.threadContext?.rightFileStart?.line ?? t.threadContext?.leftFileStart?.line
      out.push({
        root: {
          ...mark(root, rootId, Number(t.id)), url: this.threadUrl(prId, t.id),
          ...(typeof path === 'string' ? { inline: { path: stripLeadingSlash(path), ...(typeof line === 'number' ? { line } : {}) } } : {}),
        },
        // The summary thread keeps answering after a human resolves it, so the adapter never reports a thread as resolved.
        resolved: false,
        comments: live.filter(c => c !== root).map(c => mark(c, String(c.id), c.id, c.parentCommentId === root.id || !liveIds.has(c.parentCommentId) ? rootId : String(c.parentCommentId))).sort((a, b) => a.seq - b.seq),
        ...(size && (size.count >= COMMENT_CAP || size.max >= COMMENT_CAP) ? { full: true as const } : {}),
      })
    }
    return out
  }

  async postTopLevelComment(prId: string, body: string): Promise<PostedComment> {
    const repo = this.getRepoSlug()
    const { data } = await this.client.post(`/repositories/${encodeURIComponent(repo)}/pullRequests/${prId}/threads`, {
      comments: [{ parentCommentId: 0, content: body, commentType: 1 }],
    })
    const c = data?.comments?.[0]
    if (data?.id === undefined || c?.id === undefined) throw new Error('Azure created thread response had no comment')
    return { id: `${data.id}:${c.id}`, authorIds: lowerId(c.author?.id), url: this.threadUrl(prId, data.id), createdOn: c.publishedDate ?? '' }
  }

  async postThreadComment(prId: string, rootId: string, body: string): Promise<PostedComment> {
    const repo = this.getRepoSlug()
    const [threadId, commentId] = rootId.split(':')
    const { data } = await this.client.post(`/repositories/${encodeURIComponent(repo)}/pullRequests/${prId}/threads/${threadId}/comments`, { content: body, parentCommentId: Number(commentId), commentType: 1 })
    // A reply id is thread-local, but an edit needs the thread too.
    return { id: String(data.id), editId: `${threadId}:${data.id}`, authorIds: lowerId(data.author?.id), url: this.threadUrl(prId, threadId), createdOn: data.publishedDate ?? '' }
  }

  async editComment(prId: string, commentId: string, body: string): Promise<void> {
    const repo = this.getRepoSlug()
    const [threadId, id] = commentId.split(':')
    if (!id) throw new Error(`Azure comment id ${commentId} has no thread (expected "thread:comment")`)
    await this.client.patch(`/repositories/${encodeURIComponent(repo)}/pullRequests/${prId}/threads/${threadId}/comments/${id}`, { content: body })
  }

  // A summary created Active by an older version would block "Check for comment resolution"; status 0 reads back as no status.
  async unblockSummary(prId: string, rootId: string, dryRun = false): Promise<void> {
    const threadId = this.blockingRoots.get(rootId)
    if (threadId === undefined || this.unblocked.has(rootId)) return
    if (dryRun) { console.log(`  [dry-run] would make summary thread ${threadId} non-blocking`); return }
    this.unblocked.add(rootId)
    try {
      await this.client.patch(`/repositories/${encodeURIComponent(this.getRepoSlug())}/pullRequests/${prId}/threads/${threadId}`, { status: 0 })
    } catch (err: unknown) {
      console.warn(`  Summary thread ${threadId} could not be made non-blocking (${(err as Error)?.message})`)
    }
  }

  async postReviewEvent(prId: string, e: ReviewEvent, opts: { isAgent: (ids: readonly string[]) => boolean; dryRun: boolean }): Promise<ReviewEventResult> {
    const text = azureEventText(e)
    const summaryThread = e.summary.rootId.split(':')[0]
    const c7 = e.head.slice(0, 7)
    if (summaryThread) {
      let threads: any[]
      try {
        threads = await this.fetchAllThreads(prId)
      } catch (err: unknown) {
        throw new ReviewEventLookupError((err as Error)?.message ?? 'lookup failed')
      }
      for (const t of threads) {
        if (t.isDeleted || prop(t, THREAD_TYPE) !== 'AutoCompleteUpdate') continue
        const root = (t.comments ?? []).find((c: any) => c.parentCommentId === 0)
        if (!root || !opts.isAgent(lowerId(root.author?.id))) continue
        const keyed = prop(t, AZURE_EVENT_KEYS.summary) !== undefined
        const match = keyed
          ? prop(t, AZURE_EVENT_KEYS.summary) === summaryThread && prop(t, AZURE_EVENT_KEYS.number) === String(e.n) && prop(t, AZURE_EVENT_KEYS.commit) === c7
          : sameEvent(parseEventText(root.content ?? ''), e)
        if (match) return { status: 'exists', id: String(t.id), text }
      }
    }
    if (opts.dryRun) {
      console.log(`  [dry-run] would post history event: ${text}`)
      return { status: 'dry_run', text }
    }
    const repo = this.getRepoSlug()
    // Dedup keys live in properties so a dropped details URL cannot hide an event.
    const { data } = await this.client.post(`/repositories/${encodeURIComponent(repo)}/pullRequests/${prId}/threads`, {
      comments: [{ parentCommentId: 0, content: text, commentType: 3 }],
      properties: {
        [THREAD_TYPE]: strProp('AutoCompleteUpdate'),
        [AZURE_EVENT_KEYS.summary]: strProp(summaryThread),
        [AZURE_EVENT_KEYS.number]: strProp(String(e.n)),
        [AZURE_EVENT_KEYS.commit]: strProp(c7),
      },
    })
    return { status: 'posted', id: String(data.id), text }
  }

  mentionedIds(body: string): string[] {
    const text = body.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`]*`/g, ' ')
    const ids = new Set<string>()
    for (const re of [MENTION_MARKDOWN, MENTION_HTML]) for (const m of text.matchAll(re)) ids.add(m[1].toLowerCase())
    return [...ids]
  }

  replyAgentIdentity(): AgentIdentity | null {
    // A configured id is the whole identity: other footer authors may be people quoting the agent.
    const authors = [...this.agentAuthors].filter(([id]) => !this.configuredAgentId || id === this.configuredAgentId)
    const ids = this.configuredAgentId ? [this.configuredAgentId] : authors.map(([id]) => id).filter(Boolean)
    const names = authors.map(([, n]) => n).filter(Boolean)
    if (ids.length === 0 && names.length === 0) return null
    return { ids, names }
  }

  setRepoSlug(slug: string): void {
    this.repoSlug = slug
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private noteAgentAuthor(author: any): void {
    const name = typeof author?.displayName === 'string' ? author.displayName.toLowerCase() : ''
    const [id = ''] = lowerId(author?.id)
    this.agentAuthors.set(id, name)
  }

  private getRepoSlug(): string {
    if (!this.repoSlug) throw new Error('repo slug not set on AzureDevOpsAdapter')
    return this.repoSlug
  }

  /** Resolve the PR's base (target branch) and target (source branch) commit SHAs. */
  private async getPrCommits(prId: string): Promise<{ base: string; target: string }> {
    const repo = this.getRepoSlug()
    const { data } = await this.client.get(`/repositories/${encodeURIComponent(repo)}/pullRequests/${prId}`)
    return {
      base: data.lastMergeTargetCommit?.commitId ?? '',
      target: data.lastMergeSourceCommit?.commitId ?? '',
    }
  }

  /** Azure's diffs/commits requires full 40-char SHAs, but review footers carry an abbreviated
   *  hash. Resolve it by prefix-matching the commits reachable from `reachableFrom` — a full SHA
   *  we already hold (the current PR source commit) — then the PR's pushed heads. */
  private async resolveCommit(ref: string, reachableFrom: string, via: AxiosInstance = this.client): Promise<string> {
    if (/^[0-9a-f]{40}$/i.test(ref)) return ref
    const known = this.resolved.get(ref)
    if (known) return known
    const full = await this.lookupCommit(ref, reachableFrom, via)
    this.resolved.set(ref, full)
    return full
  }

  private async recentCommits(reachableFrom: string, via: AxiosInstance, timeout?: number): Promise<any[]> {
    const repo = this.getRepoSlug()
    const { data }: { data: any } = await via.get(`/repositories/${encodeURIComponent(repo)}/commits`, {
      params: {
        'searchCriteria.itemVersion.version': reachableFrom,
        'searchCriteria.itemVersion.versionType': 'commit',
        'searchCriteria.$top': 200,
      },
      ...(timeout ? { timeout } : {}),
    })
    return data.value ?? []
  }

  // Only the newest 200 commits are searched and the PR iterations are not, so a rebased-away commit reads as unreachable.
  async ancestorCommit(prefix: string, head: string): Promise<string | null> {
    const matches = (await this.recentCommits(head, this.sinceFoundClient, SINCE_FOUND_TIMEOUT_MS)).filter((c: any) => typeof c.commitId === 'string' && c.commitId.startsWith(prefix))
    if (matches.length > 1) throw new Error(`abbreviated commit ${prefix} matches ${matches.length} commits`)
    return matches.length === 1 ? (matches[0].commitId as string) : null
  }

  private async lookupCommit(ref: string, reachableFrom: string, via: AxiosInstance): Promise<string> {
    const recent = await this.recentCommits(reachableFrom, via)
    const matches = recent.filter((c: any) => typeof c.commitId === 'string' && c.commitId.startsWith(ref))
    // Taking the first of several would diff against the wrong commit; failing here keeps the full-diff fallback.
    if (matches.length > 1) throw new Error(`abbreviated commit ${ref} matches ${matches.length} commits`)
    if (matches.length === 1) return matches[0].commitId as string
    const notFound = `cannot resolve abbreviated commit ${ref} within the ${recent.length} most recent commits`
    if (!this.prId) throw new Error(notFound)
    // A rebase or force-push removes the reviewed head from the branch history; the PR's iterations still list it.
    let iterationHead: string | undefined
    try {
      iterationHead = await this.findIterationHead(this.prId, ref, via)
    } catch (err: unknown) {
      throw new Error(`${notFound}; PR iterations lookup failed (${(err as Error).message})`)
    }
    if (!iterationHead) throw new Error(`${notFound} or among the PR's iterations`)
    return iterationHead
  }

  private async findIterationHead(prId: string, prefix: string, via: AxiosInstance): Promise<string | undefined> {
    const repo = this.getRepoSlug()
    const { data }: { data: any } = await via.get(`/repositories/${encodeURIComponent(repo)}/pullRequests/${prId}/iterations`)
    for (const iteration of data.value ?? []) {
      const id = iteration.sourceRefCommit?.commitId
      if (typeof id === 'string' && id.startsWith(prefix)) return id
    }
    return undefined
  }

  // Only our own history-event threads are hidden; every other thread, typed or not, stays as it was.
  private async fetchThreads(prId: string): Promise<any[]> {
    return (await this.fetchAllThreads(prId)).filter(t => !isEventThread(t))
  }

  private async fetchAllThreads(prId: string): Promise<any[]> {
    const repo = this.getRepoSlug()
    const { data } = await this.client.get(`/repositories/${encodeURIComponent(repo)}/pullRequests/${prId}/threads`)
    const threads = data.value ?? []
    // Drop deleted comments so no flow treats a tombstone as a real review/reply.
    for (const t of threads) {
      if (!t.comments) continue
      rawSize.set(t, { count: t.comments.length, max: t.comments.reduce((m: number, c: any) => Math.max(m, Number(c.id) || 0), 0) })
      t.comments = t.comments.filter((c: any) => !c.isDeleted)
    }
    return threads
  }

  private threadUrl(prId: string, threadId: number | string): string {
    return `${this.baseUrl}/${encodeURIComponent(this.org)}/${encodeURIComponent(this.project)}/_git/${encodeURIComponent(this.getRepoSlug())}/pullrequest/${prId}?discussionId=${threadId}`
  }

  /** GET diffs/commits and normalize to blob-only changes (folders/trees dropped). */
  private async fetchCommitDiff(baseVersion: string, targetVersion: string, diffCommonCommit: boolean, via: AxiosInstance = this.client): Promise<AzureCommitDiff> {
    const repo = this.getRepoSlug()
    const changes: AzureChange[] = []
    let baseCommit = baseVersion
    let commonCommit: string | undefined
    let targetCommit = targetVersion
    let skip = 0

    // Live Azure omits allChangesIncluded on every page but the last, so only an explicit true (or an empty page) ends the loop.
    for (let page = 0; ; page++) {
      if (page >= MAX_DIFF_PAGES) throw new DiffPageCapError(`diffs/commits still returned changes after ${MAX_DIFF_PAGES} pages`)
      const { data }: { data: any } = await via.get(`/repositories/${encodeURIComponent(repo)}/diffs/commits`, {
        params: {
          baseVersion, baseVersionType: 'commit',
          targetVersion, targetVersionType: 'commit',
          diffCommonCommit,
          '$top': this.pageSize,
          '$skip': skip,
        },
      })
      baseCommit = data.baseCommit ?? baseCommit
      commonCommit = data.commonCommit ?? commonCommit
      targetCommit = data.targetCommit ?? targetCommit
      const batch: any[] = data.changes ?? []
      for (const entry of batch) {
        const item = entry.item ?? {}
        if (item.isFolder || (item.gitObjectType && item.gitObjectType !== 'blob')) continue
        const changeType = mapChangeType(String(entry.changeType ?? ''))
        if (!changeType) continue
        const path = stripLeadingSlash(item.path ?? '')
        if (!path) continue
        const originalPath = item.originalPath ?? entry.sourceServerItem
        changes.push({
          path, changeType,
          originalPath: originalPath ? stripLeadingSlash(originalPath) : undefined,
          objectId: typeof item.objectId === 'string' ? item.objectId : undefined,
          originalObjectId: typeof item.originalObjectId === 'string' ? item.originalObjectId : undefined,
        })
      }
      if (data.allChangesIncluded === true || batch.length === 0) break
      skip += batch.length
    }

    return { baseCommit, commonCommit, targetCommit, changes }
  }

  /** Reconstruct a unified diff by fetching old/new blob content and running jsdiff. */
  private async buildDiff(baseVersion: string, targetVersion: string, diffCommonCommit: boolean, strict = false, withIndex = false): Promise<string> {
    const { baseCommit, commonCommit, targetCommit, changes } = await this.fetchCommitDiff(baseVersion, targetVersion, diffCommonCommit)
    // Azure echoes the target tip as baseCommit; the three-dot change list is merge-base..head, so old blobs must come from commonCommit.
    if (diffCommonCommit && !commonCommit) console.warn('  diffs/commits returned no commonCommit - reading old blobs at baseCommit, which may show target changes as PR changes')
    const oldRef = diffCommonCommit ? (commonCommit || baseCommit) : baseCommit
    const parts: string[] = []
    for (const change of changes) {
      const patch = await this.buildFilePatch(change, oldRef, targetCommit, strict, withIndex)
      if (patch) parts.push(patch)
    }
    return parts.join('')
  }

  private async buildFilePatch(change: AzureChange, oldRef: string, newRef: string, strict: boolean, withIndex: boolean): Promise<string> {
    let oldPath: string | null
    let newPath: string | null
    let oldContent: string | null
    let newContent: string | null

    switch (change.changeType) {
      case 'add':
        oldPath = null; newPath = change.path
        oldContent = ''
        newContent = await this.contentForDiff(change.path, newRef, strict)
        break
      case 'delete':
        oldPath = change.path; newPath = null
        oldContent = await this.contentForDiff(change.path, oldRef, strict)
        newContent = ''
        break
      case 'rename': {
        const from = change.originalPath ?? change.path
        oldPath = from; newPath = change.path
        // Without a distinct original path the old side is a guess that may legitimately 404.
        oldContent = await this.contentForDiff(from, oldRef, strict && from !== change.path)
        newContent = await this.contentForDiff(change.path, newRef, strict)
        break
      }
      default:   // edit
        oldPath = change.path; newPath = change.path
        oldContent = await this.contentForDiff(change.path, oldRef, strict)
        newContent = await this.contentForDiff(change.path, newRef, strict)
    }

    if (oldContent === null || newContent === null) return ''   // binary, oversized, or missing — skip
    return buildUnifiedFilePatch(oldPath, newPath, oldContent, newContent, withIndex ? indexIds(change) : undefined)
  }

  /** Fetch blob text for diffing; null for binary/oversized, and for missing unless `mustExist`. */
  private async contentForDiff(path: string, ref: string, mustExist = false): Promise<string | null> {
    try {
      const content = await this.getFileContent(path, ref)
      if (content.length > MAX_DIFF_FILE_CHARS) return null
      if (isBinary(content)) return null
      return content
    } catch (err: unknown) {
      if (axios.isAxiosError(err) && err.response?.status === 404) {
        if (mustExist) throw new Error(`blob ${path} at ${ref.slice(0, 12)} is in the change list but returned 404`)
        return null
      }
      throw err
    }
  }
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

// Only active and pending threads hold back a PR under the comment-resolution policy; the API returns the name, older shapes the number.
function blocksCompletion(status: unknown): boolean {
  return status === 'active' || status === 'pending' || status === 1 || status === 6
}

function stripRefsHeads(ref: string | undefined): string {
  return (ref ?? '').replace(/^refs\/heads\//, '')
}

function withLeadingSlash(path: string): string {
  return path.startsWith('/') ? path : '/' + path
}

function stripLeadingSlash(path: string): string {
  return path.replace(/^\//, '')
}

/** A NUL byte anywhere marks the blob as binary — skip it from the reconstructed diff. */
function isBinary(content: string): boolean {
  for (let i = 0; i < content.length; i++) {
    if (content.charCodeAt(i) === 0) return true
  }
  return false
}

// An add has no old blob and a delete no new one; Bitbucket prints zeros there too.
const ZERO_ID = '0'.repeat(40)

function indexIds(c: AzureChange): BlobIds | undefined {
  const from = c.changeType === 'add' ? ZERO_ID : c.originalObjectId
  const to = c.changeType === 'delete' ? ZERO_ID : c.objectId
  return from && to ? { from, to } : undefined
}

// A section without hunks: the target-merge comparison needs only the path pair and the blob ids, not the text.
function blobOnlySection(c: AzureChange): string {
  const ids = indexIds(c)
  // Without both blob ids the comparison cannot prove a file unchanged, so the caller must fall back to the full delta.
  if (!ids) throw new Error(`diffs/commits returned no blob ids for ${c.path}`)
  const from = c.changeType === 'rename' ? (c.originalPath ?? c.path) : c.path
  const lines = [`diff --git a/${from} b/${c.path}`, `index ${ids.from}..${ids.to}`]
  if (c.changeType === 'rename' && from !== c.path) lines.push(`rename from ${from}`, `rename to ${c.path}`)
  lines.push(c.changeType === 'add' ? '--- /dev/null' : `--- a/${from}`, c.changeType === 'delete' ? '+++ /dev/null' : `+++ b/${c.path}`)
  return lines.join('\n') + '\n'
}

/** Map Azure VersionControlChangeType (may be comma-combined, e.g. "edit, rename"). */
function mapChangeType(ct: string): AzureChangeType | null {
  const t = ct.toLowerCase().split(',').map(s => s.trim())
  if (t.includes('rename')) return 'rename'   // captures "edit, rename" too — content diff still computed
  // A rename's vacated old path ("delete, sourceRename") must not become a rename that fetches the old path at the new commit.
  if (t.includes('delete') || t.includes('sourcerename')) return 'delete'
  if (t.includes('add')) return 'add'
  if (t.includes('edit')) return 'edit'
  return null
}

function mapStatus(ct: AzureChangeType): ChangedFile['status'] {
  switch (ct) {
    case 'add': return 'added'
    case 'delete': return 'deleted'
    case 'rename': return 'renamed'
    default: return 'modified'
  }
}

// Unset or empty (CI passes unset parameters as empty) follows the host default; only true/false is explicit. On-prem Server is not live-verified, so it stays off unless asked for.
export function azureTargetMergeCheck(baseUrl: string, explicit: string | undefined): boolean {
  if (explicit === 'true') return true
  if (explicit === 'false') return false
  try {
    const host = new URL(baseUrl).hostname.toLowerCase()
    return host === 'dev.azure.com' || host.endsWith('.visualstudio.com')
  } catch {
    return false
  }
}

export { buildUnifiedFilePatch }
