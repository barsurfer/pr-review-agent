import axios, { AxiosInstance, AxiosRequestConfig } from 'axios'
import { hasReviewFooter, hasReplyFooter } from '../review/formatter.js'
import { decideDirectedElsewhere, mentionsAgent, maskId } from './mention-filter.js'
import type { VCSAdapter, PRInfo, ChangedFile, ReviewComment, CommentReply, ReplyResult, AgentIdentity, PostedComment, MarkedComment, MarkedThread, ProbeRoot, ReviewEvent, ReviewEventResult } from './adapter.js'
import { AGENT_REPLY_AUTHOR, authorIdOf, ReviewEventLookupError } from './adapter.js'
import { bitbucketEventText, parseEventText, sameEvent } from './review-event.js'
import { createVcsClients } from './http-retry.js'
import { MARKDOWN, type Markup } from '../render/markup.js'

// Bound every Bitbucket call so a hung request fails fast instead of stalling the whole run
const REQUEST_TIMEOUT_MS = 30_000

// Built from parent links, not API order; a chain through a deleted (absent) comment or a cycle reaches no review.
function threadMembers(comments: any[], reviewIds: ReadonlySet<string>): Set<string> {
  const parentOf = new Map<string, string | null>()
  for (const c of comments) parentOf.set(String(c.id), c.parent?.id ? String(c.parent.id) : null)
  const reaches = new Map<string, boolean>()
  const reachesReview = (start: string): boolean => {
    const path = new Set<string>()
    let cur: string | null | undefined = start
    let ok = false
    while (cur != null) {
      if (reviewIds.has(cur)) { ok = true; break }
      const known = reaches.get(cur)
      if (known !== undefined) { ok = known; break }
      if (path.has(cur) || !parentOf.has(cur)) break
      path.add(cur)
      cur = parentOf.get(cur)
    }
    for (const id of path) reaches.set(id, ok)
    return ok
  }
  const members = new Set<string>()
  for (const [id, parent] of parentOf) if (parent != null && reachesReview(parent)) members.add(id)
  return members
}

export class BitbucketAdapter implements VCSAdapter {
  readonly markup: Markup = MARKDOWN
  private readonly client: AxiosInstance
  private readonly redirectClient: Pick<AxiosInstance, 'get'>
  // Own small budget, so a rate-limited optional lookup cannot spend the waits that required calls need.
  private readonly optionalClient: AxiosInstance
  // One per run, so a found file never inherits the probes' spent waits and every symlink target together stays capped.
  private readonly foundFileClient: AxiosInstance
  // Own small budgets, so the optional target-merge check never spends the retry budget of required calls or of the instructions lookup.
  private readonly mergeCheckClient: AxiosInstance
  private readonly sinceFoundClient: AxiosInstance
  private readonly mergeCheckRedirectClient: Pick<AxiosInstance, 'get'>
  private readonly identityClient: AxiosInstance
  private readonly workspace: string
  private readonly authHeader: string
  private readonly baseHost: string

  constructor(baseUrl: string, workspace: string, username: string, token: string, lookupRetry = true) {
    this.workspace = workspace
    this.authHeader = 'Basic ' + Buffer.from(`${username}:${token}`).toString('base64')
    try { this.baseHost = new URL(baseUrl).host } catch { this.baseHost = '' }
    const clients = createVcsClients(axios.create({
      baseURL: baseUrl,
      timeout: REQUEST_TIMEOUT_MS,
      headers: {
        Authorization: this.authHeader,
        'Content-Type': 'application/json',
      },
    }), 'bitbucket', { lookupRetry, redirectBase: axios })
    this.client = clients.required
    this.optionalClient = clients.optional
    this.foundFileClient = clients.foundFile
    this.redirectClient = clients.redirect!
    this.mergeCheckClient = clients.mergeCheck
    this.sinceFoundClient = clients.sinceFound
    this.identityClient = clients.identity
    this.mergeCheckRedirectClient = clients.mergeCheckRedirect!
  }

  /** Follow 302 redirects while preserving auth (axios strips auth on redirect).
   *  Only re-attach auth on same-host redirects — never leak the token to another host. */
  private async getFollowingRedirects(url: string, config: AxiosRequestConfig = {}, via: Pick<AxiosInstance, 'get'> = this.client, redirectVia: Pick<AxiosInstance, 'get'> = this.redirectClient): Promise<any> {
    const res = await via.get(url, { ...config, maxRedirects: 0, timeout: REQUEST_TIMEOUT_MS, validateStatus: s => s < 400 || s === 302 })
    if (res.status === 302 && res.headers.location) {
      const location = res.headers.location as string
      let sameHost = false
      try { sameHost = new URL(location).host === this.baseHost } catch { sameHost = false }
      if (!sameHost) {
        console.warn(`  Redirect to a different host — not forwarding auth`)
      }
      return redirectVia.get(location, {
        ...config,
        timeout: REQUEST_TIMEOUT_MS,
        headers: sameHost ? { ...config.headers, Authorization: this.authHeader } : { ...config.headers },
      })
    }
    return res
  }

  async getPullRequestInfo(prId: string): Promise<PRInfo> {
    const repoSlug = this.getRepoSlug()
    const { data } = await this.client.get(
      `/repositories/${this.workspace}/${repoSlug}/pullrequests/${prId}`
    )
    return {
      id: String(data.id),
      title: data.title,
      description: data.description ?? '',
      author: data.author?.display_name ?? 'Unknown',
      sourceBranch: data.source.branch.name,
      targetBranch: data.destination.branch.name,
      sourceCommit: data.source.commit.hash,
      targetCommit: data.destination?.commit?.hash,
    }
  }

  async getDiff(prId: string): Promise<string> {
    const repoSlug = this.getRepoSlug()
    const { data } = await this.getFollowingRedirects(
      `/repositories/${this.workspace}/${repoSlug}/pullrequests/${prId}/diff`,
      { headers: { Accept: 'text/plain' }, responseType: 'text' }
    )
    return data as string
  }

  async getChangedFiles(prId: string): Promise<ChangedFile[]> {
    const repoSlug = this.getRepoSlug()
    const files: ChangedFile[] = []

    // First request may redirect — use redirect-safe helper
    const first = await this.getFollowingRedirects(
      `/repositories/${this.workspace}/${repoSlug}/pullrequests/${prId}/diffstat`
    )
    for (const entry of first.data.values) {
      const path: string = entry.new?.path ?? entry.old?.path
      const status = this.mapStatus(entry.status)
      if (path) files.push({ path, status })
    }

    // Pagination pages are direct URLs, no redirect
    let next = first.data.next ?? null
    while (next) {
      const { data } = await this.client.get(next)
      for (const entry of data.values) {
        const path: string = entry.new?.path ?? entry.old?.path
        const status = this.mapStatus(entry.status)
        if (path) files.push({ path, status })
      }
      next = data.next ?? null
    }

    return files
  }

  async getFileContent(filePath: string, ref: string): Promise<string> {
    return this.readFile(this.client, filePath, ref)
  }

  async getFileContentOptional(filePath: string, ref: string): Promise<string> {
    return this.readFile(this.sinceFoundClient, filePath, ref)
  }

  private async readFile(client: AxiosInstance, filePath: string, ref: string): Promise<string> {
    const repoSlug = this.getRepoSlug()
    const { data } = await client.get(
      `/repositories/${this.workspace}/${repoSlug}/src/${ref}/${filePath}`,
      { responseType: 'text' }
    )
    return data as string
  }

  async getRepoFileContent(filePath: string, ref = 'HEAD', opts?: { found?: boolean }): Promise<string | null> {
    const repoSlug = this.getRepoSlug()
    try {
      const { data } = await (opts?.found ? this.foundFileClient : this.optionalClient).get(
        `/repositories/${this.workspace}/${repoSlug}/src/${ref}/${filePath}`,
        { responseType: 'text' }
      )
      return data as string
    } catch (err: unknown) {
      if (axios.isAxiosError(err) && err.response?.status === 404) return null
      throw err
    }
  }

  async postComment(prId: string, body: string): Promise<{ url: string } | void> {
    return this.postedUrl(prId, await this.client.post(
      `/repositories/${this.workspace}/${this.getRepoSlug()}/pullrequests/${prId}/comments`,
      { content: { raw: body } }
    ))
  }

  private postedUrl(prId: string, res: { data?: any } | undefined): { url: string } | void {
    const data = res?.data
    if (data?.id === undefined || data.id === null) return
    const prLink = data.pullrequest?.links?.html?.href ?? `https://bitbucket.org/${this.workspace}/${this.getRepoSlug()}/pull-requests/${prId}`
    return { url: data.links?.html?.href ?? `${prLink}#comment-${data.id}` }
  }

  // All PR comments, paginated, with deleted tombstones dropped so no flow treats them as real.
  private async fetchComments(prId: string): Promise<any[]> {
    const repoSlug = this.getRepoSlug()
    const out: any[] = []
    let url: string | null = `/repositories/${this.workspace}/${repoSlug}/pullrequests/${prId}/comments`
    while (url) {
      const { data }: { data: any } = await this.client.get(url)
      for (const c of data.values) if (!c.deleted) out.push(c)
      url = data.next ?? null
    }
    return out
  }

  async getPreviousReviewComments(prId: string, probe?: (root: ProbeRoot) => void): Promise<ReviewComment[]> {
    const comments: ReviewComment[] = []
    for (const c of await this.fetchComments(prId)) {
      const body: string = c.content?.raw ?? ''
      if (probe && !c.parent?.id) {
        probe({
          id: String(c.id), seq: Number(c.id), body, author: c.user?.display_name ?? 'Unknown', authorIds: this.idsOf(c.user), createdOn: c.created_on ?? '',
          ...(c.inline?.path ? { inline: { path: String(c.inline.path), ...(typeof c.inline.to === 'number' ? { line: c.inline.to } : {}) } } : {}),
        })
      }
      // Match the agent's exact footer line, not a substring — a human writing
      // "Reviewed by me" must not be mistaken for an agent review
      if (hasReviewFooter(body)) {
        comments.push({
          id: String(c.id),
          body,
          createdOn: c.created_on,
          resolved: c.resolution != null,   // a human marked this review thread resolved
        })
      }
    }
    return comments
  }

  async getRepliesToReviewComments(prId: string, reviewCommentIds: string[], includeAnswered = false): Promise<ReplyResult> {
    const reviewIdSet = new Set(reviewCommentIds)
    this.agentIds = new Set()
    this.agentNames = new Set()
    const humanReplies: CommentReply[] = []
    let agentReplyCount = 0
    let latestAgentReply = ''   // ISO timestamp of our most recent reply

    const comments = await this.fetchComments(prId)
    const inThread = threadMembers(comments, reviewIdSet)
    const agentCommentIds = new Set<string>()
    for (const c of comments) {
      if (!reviewIdSet.has(String(c.id)) && !hasReplyFooter(c.content?.raw ?? '')) continue
      agentCommentIds.add(String(c.id))
      // Agent identity = authors of our reviews and replies; derivation only adds ids, so a human is never taken for the agent.
      if (c.user) {
        if (c.user.account_id) this.agentIds.add(String(c.user.account_id))
        if (c.user.uuid) this.agentIds.add(String(c.user.uuid).replace(/[{}]/g, ''))
        if (c.user.display_name) this.agentNames.add(String(c.user.display_name).toLowerCase())
        if (c.user.nickname) this.agentNames.add(String(c.user.nickname).toLowerCase())
      }
    }
    let identityWarned = false

    for (const c of comments) {
      const body: string = c.content?.raw ?? ''
      if (!inThread.has(String(c.id))) continue
      const parentId = String(c.parent.id)
      if (hasReplyFooter(body)) {
        agentReplyCount++
        if (c.created_on > latestAgentReply) latestAgentReply = c.created_on
        // For delta reviews, include agent replies so the model sees its own prior conclusions
        if (includeAnswered) {
          humanReplies.push({
            id: String(c.id),
            parentId,
            author: AGENT_REPLY_AUTHOR,
            body,
            createdOn: c.created_on,
          })
        }
        continue
      }
      // A reply to an agent comment is addressed to the agent implicitly; one to a human only when it @-mentions the agent.
      let contextOnly = false
      if (!agentCommentIds.has(parentId)) {
        if (this.agentIds.size === 0) {
          if (!identityWarned) console.warn('  Could not derive the agent id-set (nested-reply @-mention rule inert this run)')
          identityWarned = true
        } else {
          contextOnly = !mentionsAgent(body, this.agentIds, this.agentNames)
        }
      }
      humanReplies.push({
        id: String(c.id),
        parentId,
        author: c.user?.display_name ?? 'Unknown',
        ...authorIdOf(c.user?.uuid ?? c.user?.account_id),
        ...(contextOnly ? { contextOnly: true as const } : {}),
        body,
        createdOn: c.created_on,
      })
    }
    // RESPOND_TO_REPLIES answers under the last reply's parent, so the newest must come last whatever the API order.
    humanReplies.sort((a, b) => (a.createdOn < b.createdOn ? -1 : a.createdOn > b.createdOn ? 1 : 0))

    // For delta review context: return all human replies
    if (includeAnswered) return { replies: humanReplies, agentReplyCount }
    // For reply flow: only return replies that came AFTER our last agent reply
    if (!latestAgentReply) return { replies: humanReplies, agentReplyCount }
    return { replies: humanReplies.filter(r => r.createdOn > latestAgentReply), agentReplyCount }
  }

  async postReply(prId: string, parentId: string, body: string): Promise<{ url: string } | void> {
    return this.postedUrl(prId, await this.client.post(
      `/repositories/${this.workspace}/${this.getRepoSlug()}/pullrequests/${prId}/comments`,
      { parent: { id: Number(parentId) }, content: { raw: body } }
    ))
  }

  // Both id forms, so the identity check matches whichever one the setting or /user carries.
  private idsOf(user: any): string[] {
    const ids: string[] = []
    if (user?.account_id) ids.push(String(user.account_id))
    if (user?.uuid) ids.push(String(user.uuid).replace(/[{}]/g, ''))
    return ids
  }

  private async createComment(prId: string, payload: Record<string, unknown>): Promise<PostedComment> {
    const repoSlug = this.getRepoSlug()
    const { data } = await this.client.post(
      `/repositories/${this.workspace}/${repoSlug}/pullrequests/${prId}/comments`,
      payload,
    )
    const id = String(data.id)
    const prLink = data.pullrequest?.links?.html?.href ?? `https://bitbucket.org/${this.workspace}/${repoSlug}/pull-requests/${prId}`
    return { id, url: data.links?.html?.href ?? `${prLink}#comment-${id}`, createdOn: data.created_on ?? '', authorIds: this.idsOf(data.user) }
  }

  async postInlineComment(prId: string, anchor: { path: string; line: number }, body: string): Promise<PostedComment> {
    return this.createComment(prId, { content: { raw: body }, inline: { path: anchor.path, to: anchor.line } })
  }

  async postTopLevelComment(prId: string, body: string): Promise<PostedComment> {
    return this.createComment(prId, { content: { raw: body } })
  }

  async postReviewEvent(prId: string, e: ReviewEvent, opts: { isAgent: (ids: readonly string[]) => boolean; dryRun: boolean }): Promise<ReviewEventResult> {
    const text = bitbucketEventText(e, `https://bitbucket.org/${this.workspace}/${this.getRepoSlug()}/commits/${e.head}`)
    if (e.summary.rootId) {
      let comments: any[]
      try {
        comments = await this.fetchComments(prId)
      } catch (err: unknown) {
        throw new ReviewEventLookupError((err as Error)?.message ?? 'lookup failed')
      }
      const hit = comments.find(c => String(c.parent?.id) === e.summary.rootId && opts.isAgent(this.idsOf(c.user)) && sameEvent(parseEventText(c.content?.raw ?? ''), e))
      if (hit) return { status: 'exists', id: String(hit.id), text }
    }
    if (opts.dryRun) {
      console.log(`  [dry-run] would post history event: ${text}`)
      return { status: 'dry_run', text }
    }
    const posted = await this.createComment(prId, { parent: { id: Number(e.summary.rootId) }, content: { raw: text } })
    return { status: 'posted', id: posted.id, text }
  }

  async postThreadComment(prId: string, parentId: string, body: string): Promise<PostedComment> {
    return this.createComment(prId, { parent: { id: Number(parentId) }, content: { raw: body } })
  }

  async editComment(prId: string, commentId: string, body: string): Promise<void> {
    const repoSlug = this.getRepoSlug()
    await this.client.put(
      `/repositories/${this.workspace}/${repoSlug}/pullrequests/${prId}/comments/${commentId}`,
      { content: { raw: body } },
    )
  }

  async getAgentIdentity(): Promise<AgentIdentity> {
    try {
      const { data } = await this.identityClient.get('/user')
      const names = [...new Set([data?.display_name, data?.nickname].filter(Boolean).map((n: string) => String(n).toLowerCase()))]
      return { ids: this.idsOf(data), names }
    } catch {
      return { ids: [], names: [] }
    }
  }

  async listMarkedThreads(prId: string, isMarked: (body: string) => boolean): Promise<MarkedThread[]> {
    const repoSlug = this.getRepoSlug()
    const raw = await this.fetchComments(prId)
    const byId = new Map<string, any>(raw.map(c => [String(c.id), c]))
    const toMarked = (c: any): MarkedComment => ({
      id: String(c.id),
      seq: Number(c.id),
      ...(c.parent?.id ? { parentId: String(c.parent.id) } : {}),
      body: c.content?.raw ?? '',
      author: c.user?.display_name ?? 'Unknown',
      authorIds: this.idsOf(c.user),
      createdOn: c.created_on ?? '',
    })
    const rootIds = new Set<string>()
    for (const c of raw) if (!c.parent?.id && isMarked(c.content?.raw ?? '')) rootIds.add(String(c.id))

    // Walk parent links at any depth; an absent ancestor (deleted) or a cycle reaches no root.
    const rootOf = (id: string): string | null => {
      const seen = new Set<string>()
      let cur: string | undefined = id
      while (cur !== undefined) {
        if (rootIds.has(cur)) return cur
        if (seen.has(cur)) return null
        seen.add(cur)
        const c = byId.get(cur)
        cur = c?.parent?.id ? String(c.parent.id) : undefined
      }
      return null
    }
    const children = new Map<string, MarkedComment[]>()
    for (const c of raw) {
      const id = String(c.id)
      if (rootIds.has(id)) continue
      const root = c.parent?.id ? rootOf(String(c.parent.id)) : null
      if (root) children.set(root, [...(children.get(root) ?? []), toMarked(c)])
    }
    const bySeq = (a: MarkedComment, b: MarkedComment) => a.seq - b.seq
    return [...rootIds].map(id => {
      const c = byId.get(id)
      const prLink = c.pullrequest?.links?.html?.href ?? `https://bitbucket.org/${this.workspace}/${repoSlug}/pull-requests/${prId}`
      return {
        root: {
          ...toMarked(c),
          url: c.links?.html?.href ?? `${prLink}#comment-${id}`,
          ...(c.inline?.path ? { inline: { path: String(c.inline.path), ...(typeof c.inline.to === 'number' ? { line: c.inline.to } : {}) } } : {}),
        },
        resolved: c.resolution != null,
        comments: (children.get(id) ?? []).sort(bySeq),
      }
    }).sort((a, b) => a.root.seq - b.root.seq)
  }

  // Agent id-set/names derived from comment authors during the last getRepliesToReviewComments; the
  // caller can only add to the set. Empty set (no identity resolved) fails safe: keep everything + warn.
  private agentIds = new Set<string>()
  private agentNames = new Set<string>()

  replyAgentIdentity(): AgentIdentity | null {
    if (this.agentIds.size === 0 && this.agentNames.size === 0) return null
    return { ids: [...this.agentIds], names: [...this.agentNames] }
  }

  async filterAddressedToAgent(replies: CommentReply[], agentIds: ReadonlySet<string>): Promise<CommentReply[]> {
    const ids = new Set<string>([...agentIds, ...this.agentIds])
    if (ids.size === 0) {
      console.warn('  Could not derive the agent id-set — keeping all replies (skip-directed-replies inert this run)')
      return replies
    }
    const kept: CommentReply[] = []
    for (const r of replies) {
      const decision = decideDirectedElsewhere(r.body, ids, this.agentNames)
      if (decision.drop) {
        console.log(`  Dropping reply ${r.id} by ${r.author} — @-directed elsewhere (matched @{${maskId((decision.matchedToken ?? '').toLowerCase())}})`)
        continue
      }
      kept.push(r)
    }
    return kept
  }

  async getCommitDiff(fromCommit: string, toCommit: string): Promise<string> {
    const repoSlug = this.getRepoSlug()
    // Bitbucket Cloud diff spec: {new}..{old} shows what new has over old
    const { data } = await this.getFollowingRedirects(
      `/repositories/${this.workspace}/${repoSlug}/diff/${toCommit}..${fromCommit}`,
      { headers: { Accept: 'text/plain' }, responseType: 'text' }
    )
    return data as string
  }

  async getPrDiffAt(sourceCommit: string, targetCommit: string): Promise<string> {
    const repoSlug = this.getRepoSlug()
    const { data } = await this.getFollowingRedirects(
      `/repositories/${this.workspace}/${repoSlug}/diff/${sourceCommit}..${targetCommit}`,
      { headers: { Accept: 'text/plain' }, responseType: 'text' },
      this.mergeCheckClient,
      this.mergeCheckRedirectClient,
    )
    return data as string
  }

  async getCommitParents(commit: string): Promise<string[]> {
    const repoSlug = this.getRepoSlug()
    const { data } = await this.mergeCheckClient.get(`/repositories/${this.workspace}/${repoSlug}/commit/${commit}`)
    return (data.parents ?? []).map((p: { hash: string }) => String(p.hash))
  }

  // The merge base of an ancestor is the ancestor itself; any other hash means the prefix is not reachable from head.
  async ancestorCommit(prefix: string, head: string): Promise<string | null> {
    const repoSlug = this.getRepoSlug()
    try {
      const { data } = await this.sinceFoundClient.get(`/repositories/${this.workspace}/${repoSlug}/merge-base/${prefix}..${head}`)
      const hash = typeof data?.hash === 'string' ? data.hash : ''
      return hash.startsWith(prefix) ? hash : null
    } catch (err: unknown) {
      if (axios.isAxiosError(err) && err.response?.status === 404) return null
      throw err
    }
  }

  // repo slug is passed in at call sites via CLI — store it after construction
  private repoSlug = ''

  setRepoSlug(slug: string): void {
    this.repoSlug = slug
  }

  private getRepoSlug(): string {
    if (!this.repoSlug) throw new Error('repo slug not set on BitbucketAdapter')
    return this.repoSlug
  }

  private mapStatus(s: string): ChangedFile['status'] {
    switch (s) {
      case 'added': return 'added'
      case 'removed': return 'deleted'
      case 'renamed': return 'renamed'
      default: return 'modified'
    }
  }
}
